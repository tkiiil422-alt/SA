/**
 * 随身工作舱 Tab 4 — 系统脉搏与宠物偏好（PulseTab）：
 * - 宿主机 CPU/内存/磁盘实时指标 + 今日费用/预算进度条
 * - 模型熔断器列表与一键重置（POST api/models/health/reset）
 * - 主动定时任务下次触发与近期错误一键重跑（POST api/schedules/:id/run）
 * - IM 通道异常一键重连（feishu / qq）、远程节点摘要与非阻塞提示（如 auth.generated）
 * - 经确认弹窗的全局暂停/恢复调度、⌘K 命令面板直达、宠物 3 模式与气泡/提示音开关
 */
import { useState } from 'react'
import { post } from '../../../api'
import { confirmAction, toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import type { PetMode } from '../types'

export interface PulseTabProps {
  board?: LiveBoardSnapshot
  disabledPlugins?: ReadonlySet<string>
  mode: PetMode
  bubblesEnabled: boolean
  soundEnabled: boolean
  onChangeMode: (mode: PetMode) => void
  onToggleBubbles: () => void
  onToggleSound: () => void
  onOpenCommandPalette?: () => void
  onCloseDeck: () => void
}

function formatTimeShort(iso?: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch {
    return ''
  }
}

export function PulseTab({
  board,
  disabledPlugins,
  mode,
  bubblesEnabled,
  soundEnabled,
  onChangeMode,
  onToggleBubbles,
  onToggleSound,
  onOpenCommandPalette,
  onCloseDeck,
}: PulseTabProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const host = board?.host
  const usage = board?.usage
  const openCircuits = board?.modelHealth?.openCircuits ?? []
  const showSchedules = !disabledPlugins?.has('scheduler')
  const schedules = showSchedules ? board?.schedules : undefined
  const channelErrors = board?.channels?.errors ?? []
  const remoteNodes = board?.remoteNodes
  const alerts = board?.alerts ?? []

  const runOp = async (key: string, fn: () => Promise<void>, okMsg: string) => {
    if (busyKey) return
    setBusyKey(key)
    try {
      await fn()
      toast(okMsg)
    } catch (e: unknown) {
      toast(`操作失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyKey(null)
    }
  }

  const togglePause = async () => {
    const nextPaused = !board?.paused
    const ok = await confirmAction(
      nextPaused
        ? '暂停全局调度后，新任务将排队等待，不会自动拉起执行工位。确认暂停吗？'
        : '确认立即恢复全局调度并继续派发任务吗？',
      {
        title: nextPaused ? '暂停全局调度' : '恢复全局调度',
        danger: nextPaused,
        okLabel: nextPaused ? '确认暂停' : '确认恢复',
      },
    )
    if (!ok) return
    await runOp(
      'pause',
      async () => { await post('api/pause', { paused: nextPaused }) },
      nextPaused ? '全局调度已暂停' : '全局调度已恢复',
    )
  }

  const memTone = (host?.memUsedPct ?? 0) >= 88 ? 'is-bad' : (host?.memUsedPct ?? 0) >= 75 ? 'is-warn' : ''
  const diskTone = typeof host?.diskFreeGb === 'number' && host.diskFreeGb < 5
    ? 'is-bad'
    : typeof host?.diskFreeGb === 'number' && host.diskFreeGb < 15
      ? 'is-warn'
      : ''
  const budgetPct = Math.min(100, Math.round((usage?.budgetUsedPct ?? 0) * 100))

  return (
    <div className="ghosyn-deck__list">
      {/* 1. 宿主机实时指标与今日预算 */}
      <div className="ghosyn-deck__card">
        <div className="ghosyn-deck__cardhead">
          <span className="ghosyn-deck__tag">宿主机 & 用量</span>
          <span className="ghosyn-deck__meta mono">
            工位 {board?.slots?.used ?? 0}/{board?.slots?.max ?? 0}
          </span>
        </div>
        <div className="ghosyn-pulse__grid">
          {host && (
            <>
              <div className="ghosyn-pulse__metric">
                <small>CPU 负载</small>
                <b className="mono">{host.load1.toFixed(2)} / {host.cpuCount}c</b>
              </div>
              <div className={`ghosyn-pulse__metric ${memTone}`}>
                <small>内存占用</small>
                <b className="mono">{host.memUsedPct}%</b>
              </div>
              <div className={`ghosyn-pulse__metric ${diskTone}`}>
                <small>磁盘剩余</small>
                <b className="mono">{host.diskFreeGb.toFixed(1)} GB</b>
              </div>
            </>
          )}
          <div className="ghosyn-pulse__metric">
            <small>今日费用</small>
            <b className="mono">${(usage?.todayUsd ?? 0).toFixed(2)}</b>
          </div>
        </div>
        {usage?.budgetEnabled && typeof usage.dailyBudgetUsd === 'number' && usage.dailyBudgetUsd > 0 && (
          <div className="ghosyn-pulse__budget">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__meta">日预算进度</span>
              <span className="ghosyn-deck__meta mono">
                ${usage.todayUsd.toFixed(2)} / ${usage.dailyBudgetUsd.toFixed(2)} ({budgetPct}%)
              </span>
            </div>
            <div className="ghosyn-deck__bar">
              <div
                className={`ghosyn-deck__barfill${budgetPct >= 100 ? ' is-bad' : budgetPct >= 80 ? ' is-warn' : ''}`}
                style={{ width: `${budgetPct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 2. 模型健康与熔断器 */}
      {openCircuits.length > 0 && (
        <div className="ghosyn-deck__card is-bad">
          <div className="ghosyn-deck__cardhead">
            <span className="ghosyn-deck__tag is-bad">模型熔断 ({openCircuits.length})</span>
            <button
              type="button"
              className="ghosyn-deck__btn"
              disabled={busyKey === 'reset:all'}
              onClick={() => void runOp(
                'reset:all',
                async () => { await post('api/models/health/reset', {}) },
                '已重置全部模型熔断状态',
              )}
            >
              全部重置
            </button>
          </div>
          {openCircuits.map(c => (
            <div key={c.ref} className="ghosyn-pulse__row">
              <span className="mono ellipsis" title={c.lastError || c.ref}>{c.ref}</span>
              <button
                type="button"
                className="ghosyn-deck__btn is-primary"
                disabled={busyKey === `reset:${c.ref}`}
                onClick={() => void runOp(
                  `reset:${c.ref}`,
                  async () => { await post('api/models/health/reset', { ref: c.ref }) },
                  `已重置模型 ${c.ref} 熔断器`,
                )}
              >
                重置
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 3. 定时巡检与错误重跑 */}
      {schedules && (schedules.enabledCount > 0 || schedules.recentErrors.length > 0) && (
        <div className="ghosyn-deck__card">
          <div className="ghosyn-deck__cardhead">
            <span className="ghosyn-deck__tag">定时巡检</span>
            <span className="ghosyn-deck__meta">
              启用 {schedules.enabledCount} 条
              {schedules.nextRun ? ` · 下次 ${formatTimeShort(schedules.nextRun.nextRunAt)}` : ''}
            </span>
          </div>
          {schedules.nextRun && (
            <p className="ghosyn-deck__cardtext ellipsis">下一项：{schedules.nextRun.name}</p>
          )}
          {schedules.recentErrors.map(sc => (
            <div key={sc.id} className="ghosyn-pulse__row">
              <span className="ellipsis" title={sc.lastSummary}>⚠ {sc.name}</span>
              <button
                type="button"
                className="ghosyn-deck__btn is-primary"
                disabled={busyKey === `sched:${sc.id}`}
                onClick={() => void runOp(
                  `sched:${sc.id}`,
                  async () => { await post(`api/schedules/${encodeURIComponent(sc.id)}/run`, {}) },
                  `已触发定时任务「${sc.name}」立即重跑`,
                )}
              >
                重跑
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 4. IM 通道异常 & 远程节点 & 非阻塞提示 */}
      {(channelErrors.length > 0 || remoteNodes || alerts.length > 0) && (
        <div className="ghosyn-deck__card">
          <div className="ghosyn-deck__cardhead">
            <span className="ghosyn-deck__tag">通道与告警</span>
            {remoteNodes && (
              <span className="ghosyn-deck__meta mono">
                节点 {remoteNodes.online} 在线 / {remoteNodes.offline} 离线
              </span>
            )}
          </div>
          {channelErrors.map(ch => (
            <div key={ch.channel} className="ghosyn-pulse__row">
              <span className="ellipsis">通道 {ch.channel}：{ch.message}</span>
              {ch.canReconnect && (ch.channel === 'feishu' || ch.channel === 'qq') && (
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busyKey === `chan:${ch.channel}`}
                  onClick={() => void runOp(
                    `chan:${ch.channel}`,
                    async () => { await post(`api/settings/${ch.channel}/reconnect`, {}) },
                    `已请求重连 ${ch.channel} 通道`,
                  )}
                >
                  重连
                </button>
              )}
            </div>
          ))}
          {alerts.slice(0, 3).map((a, idx) => (
            <div key={`${a.code || idx}`} className="ghosyn-pulse__row">
              <span className="ellipsis" title={a.text}>
                {a.level === 'error' ? '🔴 ' : '🟡 '}{a.text}
              </span>
              {a.link && (
                <a className="ghosyn-deck__btn" href={a.link} onClick={onCloseDeck}>查看</a>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 5. 全局调度操作 & 宠物运行模式 */}
      <div className="ghosyn-deck__card">
        <div className="ghosyn-deck__cardhead">
          <span className="ghosyn-deck__tag">快捷控制</span>
          <div className="ghosyn-deck__acts">
            <button
              type="button"
              className={board?.paused ? 'ghosyn-deck__btn is-primary' : 'ghosyn-deck__btn is-danger'}
              disabled={busyKey === 'pause'}
              onClick={() => void togglePause()}
            >
              {board?.paused ? '恢复调度' : '暂停调度'}
            </button>
            {onOpenCommandPalette && (
              <button
                type="button"
                className="ghosyn-deck__btn"
                onClick={() => { onCloseDeck(); onOpenCommandPalette() }}
              >
                ⌘K 命令
              </button>
            )}
          </div>
        </div>

        <div className="ghosyn-deck__seg" role="group" aria-label="宠物运行模式">
          <button
            type="button"
            className={mode === 'smart_roam' ? 'is-on' : ''}
            onClick={() => onChangeMode('smart_roam')}
          >
            智能巡游
          </button>
          <button
            type="button"
            className={mode === 'docked' ? 'is-on' : ''}
            onClick={() => onChangeMode('docked')}
          >
            停靠静驻
          </button>
          <button
            type="button"
            className={mode === 'focus' ? 'is-on' : ''}
            onClick={() => onChangeMode('focus')}
          >
            专注免打扰
          </button>
        </div>

        <div className="ghosyn-pulse__toggles">
          <button
            type="button"
            className={bubblesEnabled ? 'ghosyn-deck__btn is-primary' : 'ghosyn-deck__btn'}
            onClick={onToggleBubbles}
          >
            主动气泡：{bubblesEnabled ? '开' : '关'}
          </button>
          <button
            type="button"
            className={soundEnabled ? 'ghosyn-deck__btn is-primary' : 'ghosyn-deck__btn'}
            onClick={onToggleSound}
          >
            提示音：{soundEnabled ? '开' : '关'}
          </button>
          <a className="ghosyn-deck__btn" href="#/system" onClick={onCloseDeck}>
            系统监控 ↗
          </a>
        </div>
      </div>
    </div>
  )
}
