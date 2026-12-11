/**
 * 随身工作舱 Tab 5 — 智能洞察与宠物大脑（InsightsTab）：
 * - 实时系统健康评分（0-100 / S-D 级）与宠物成长等级（Lv.1~5 + XP 进度 + 协同计数）
 * - 自动根因诊断洞察卡片 + 一键原地自愈（重置熔断、重跑巡检、重连通道、恢复调度、带上下文 SA 诊断）
 * - 三套宠物性格人设热切换（专业精简 / 元气伙伴 / 首席架构师）
 * - 近期宠物协助行动时间线
 */
import { useState } from 'react'
import { post } from '../../../api'
import { ago } from '../../../hooks'
import { confirmAction, toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import {
  PET_PERSONA_META,
  computePetLevel,
  formatPersonaCopy,
} from '../intelligence'
import { recordPetBrainEvent } from '../storage'
import type {
  PetBrainProfile,
  PetDeckTab,
  PetHealthReport,
  PetInsight,
  PetPersona,
} from '../types'

export interface InsightsTabProps {
  board?: LiveBoardSnapshot
  health: PetHealthReport
  brain: PetBrainProfile
  persona: PetPersona
  onChangePersona: (p: PetPersona) => void
  onSelectTab: (tab: PetDeckTab) => void
  onAskCopilot: (prompt: string) => void
  onCloseDeck: () => void
}

export function InsightsTab({
  health,
  brain,
  persona,
  onChangePersona,
  onSelectTab,
  onAskCopilot,
  onCloseDeck,
}: InsightsTabProps) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const levelInfo = computePetLevel(brain.xp)

  const runInsightAction = async (ins: PetInsight) => {
    if (busyId) return
    if (ins.actionKind === 'open_tab' && ins.actionPayload) {
      onSelectTab(ins.actionPayload as PetDeckTab)
      return
    }
    if (ins.actionKind === 'navigate' && ins.actionPayload) {
      window.location.hash = ins.actionPayload
      onCloseDeck()
      return
    }
    if (ins.actionKind === 'ask_copilot' && ins.actionPayload) {
      onAskCopilot(ins.actionPayload)
      return
    }

    setBusyId(ins.id)
    try {
      if (ins.actionKind === 'reset_circuits') {
        await post('api/models/health/reset', {})
        recordPetBrainEvent('heal', '一键重置全部模型熔断器', 18)
        toast(formatPersonaCopy(persona, 'healed', '已重置全部模型熔断状态'))
      } else if (ins.actionKind === 'rerun_schedule' && ins.actionPayload) {
        await post(`api/schedules/${encodeURIComponent(ins.actionPayload)}/run`, {})
        recordPetBrainEvent('heal', `重跑异常巡检 ${ins.actionPayload}`, 12)
        toast('已触发定时巡检立即重跑')
      } else if (ins.actionKind === 'reconnect_channel' && ins.actionPayload) {
        await post(`api/settings/${encodeURIComponent(ins.actionPayload)}/reconnect`, {})
        recordPetBrainEvent('heal', `重连通道 ${ins.actionPayload}`, 15)
        toast(`已请求重连 ${ins.actionPayload} 通道`)
      } else if (ins.actionKind === 'resume_pause') {
        const ok = await confirmAction('确认立即恢复全局调度并继续自动派发工单？', {
          title: '恢复全局调度',
          okLabel: '确认恢复',
        })
        if (ok) {
          await post('api/pause', { paused: false })
          recordPetBrainEvent('heal', '恢复全局任务调度', 12)
          toast('全局调度已恢复')
        }
      }
    } catch (e: unknown) {
      toast(`执行失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyId(null)
    }
  }

  const scoreCls = health.tone === 'bad' ? 'is-bad' : health.tone === 'warn' ? 'is-warn' : ''

  return (
    <div className="ghosyn-deck__list">
      {/* 1. 系统健康分 + 宠物成长等级头卡 */}
      <div className="ghosyn-insight__hero">
        <div style={{ minWidth: 0 }}>
          <div className="ghosyn-insight__scorewrap">
            <span className={`ghosyn-insight__score ${scoreCls}`}>{health.score}</span>
            <span className="ghosyn-deck__meta">分 · {health.grade} 级健康</span>
          </div>
          <p className="ghosyn-deck__cardtext" style={{ marginTop: 2 }}>{health.summary}</p>
        </div>
        <div style={{ textAlign: 'right', flex: 'none' }}>
          <span className="ghosyn-deck__lvbadge">Lv.{levelInfo.level} {levelInfo.title}</span>
          <div className="ghosyn-deck__meta mono" style={{ marginTop: 3 }}>
            XP {levelInfo.xp}{levelInfo.nextXp ? ` / ${levelInfo.nextXp}` : ' MAX'}
          </div>
          <div className="ghosyn-insight__xpbar" style={{ width: 84, marginLeft: 'auto' }}>
            <div className="ghosyn-insight__xpfill" style={{ width: `${levelInfo.progressPct}%` }} />
          </div>
        </div>
      </div>

      {/* 2. 智能根因洞察与一键自愈剧本 */}
      {health.insights.map(ins => {
        const cardTone = ins.severity === 'critical' ? 'is-bad' : ins.severity === 'warn' ? 'is-warn' : ins.severity === 'tip' ? 'is-accent' : ''
        const tagTone = ins.severity === 'critical' ? 'is-bad' : ins.severity === 'warn' ? 'is-warn' : 'is-accent'
        const sevLabel = ins.severity === 'critical' ? '高优异常' : ins.severity === 'warn' ? '建议处理' : ins.severity === 'tip' ? '智能建议' : '运行提示'
        return (
          <div key={ins.id} className={`ghosyn-deck__card ${cardTone}`}>
            <div className="ghosyn-deck__cardhead">
              <span className={`ghosyn-deck__tag ${tagTone}`}>{sevLabel}</span>
              <span className="ghosyn-deck__meta">{ins.category.toUpperCase()}</span>
            </div>
            <p className="ghosyn-deck__cardtitle">{ins.title}</p>
            <p className="ghosyn-deck__cardtext">{ins.detail}</p>
            <div className="ghosyn-deck__acts">
              <button
                type="button"
                className="ghosyn-deck__btn is-primary"
                disabled={busyId === ins.id}
                onClick={() => void runInsightAction(ins)}
              >
                {busyId === ins.id ? '执行中…' : ins.actionLabel}
              </button>
              <button
                type="button"
                className="ghosyn-deck__btn"
                onClick={() => onAskCopilot(`请结合当前态势深入分析并给出处置步骤：${ins.title}（${ins.detail}）`)}
              >
                让 SA 深入分析
              </button>
            </div>
          </div>
        )
      })}

      {/* 3. AI 性格人设与协同战绩 */}
      <div className="ghosyn-deck__card">
        <div className="ghosyn-deck__cardhead">
          <span className="ghosyn-deck__tag">伴侣人设</span>
          <span className="ghosyn-deck__meta mono">
            审批 {brain.stats.approvals} · 快问 {brain.stats.asks} · 自愈 {brain.stats.heals}
          </span>
        </div>
        <div className="ghosyn-deck__seg" role="group" aria-label="宠物性格人设">
          {(['pro', 'cheerful', 'architect'] as PetPersona[]).map(pid => (
            <button
              key={pid}
              type="button"
              className={persona === pid ? 'is-on' : ''}
              title={PET_PERSONA_META[pid].desc}
              onClick={() => onChangePersona(pid)}
            >
              {PET_PERSONA_META[pid].label}
            </button>
          ))}
        </div>
        <p className="ghosyn-deck__meta" style={{ margin: 0 }}>{PET_PERSONA_META[persona].desc}</p>
      </div>

      {/* 4. 近期协同行动时间线 */}
      {brain.activities.length > 0 && (
        <div className="ghosyn-deck__card">
          <div className="ghosyn-deck__cardhead">
            <span className="ghosyn-deck__tag">协同记忆</span>
            <span className="ghosyn-deck__meta">最近 {Math.min(6, brain.activities.length)} 条</span>
          </div>
          <div className="ghosyn-log__list">
            {brain.activities.slice(0, 6).map(act => (
              <div key={act.id} className="ghosyn-log__item">
                <span className="ellipsis">{act.text}</span>
                <span className="ghosyn-deck__meta mono" style={{ flex: 'none' }}>{ago(act.at) || '刚刚'}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
