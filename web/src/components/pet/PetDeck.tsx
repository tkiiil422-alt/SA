/**
 * Ghosyn 随身工作舱主壳（PetDeck 旗舰 5-Tab 版）：
 * 采用三段式稳定布局，严格保障所有历史测试契约：
 * 1. 顶部常驻态势摘要（状态灯 + 标签 + 健康评分胶囊 + 等级徽章 + live/轮询 + 宽屏切换 + summary + 活跃引擎胶囊）
 * 2. 中部 5-Tab 原地运维工作区（待办 / 工位 / 问 GY / 洞察 / 脉搏）
 * 3. 底部固定控制条（保留「停止巡游 / 开启巡游」「停靠默认角」「最小化收起」精确文案 + 专注免打扰快捷切换）
 */
import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { engineMeta } from '../../engine-meta'
import type { LiveBoardSnapshot } from '../../../../src/shared/api-types.ts'
import { computePetLevel } from './intelligence'
import type {
  PetBrainProfile,
  PetDeckTab,
  PetHealthReport,
  PetMode,
  PetPageContext,
  PetPersona,
  PetStatusView,
} from './types'
import { ApprovalsTab } from './tabs/ApprovalsTab'
import { FleetTab } from './tabs/FleetTab'
import { InsightsTab } from './tabs/InsightsTab'
import { MiniCopilotTab } from './tabs/MiniCopilotTab'
import { PulseTab } from './tabs/PulseTab'

export interface PetDeckProps {
  board?: LiveBoardSnapshot
  status: PetStatusView
  health: PetHealthReport
  brain: PetBrainProfile
  persona: PetPersona
  deckExpanded: boolean
  liveLabel: string
  activeTab: PetDeckTab
  onSelectTab: (tab: PetDeckTab) => void
  layout: { width: number; leftOffset: number; vertClass: 'is-top' | 'is-bottom'; maxHeight: number }
  pageCtx: PetPageContext
  disabledPlugins?: ReadonlySet<string>
  roaming: boolean
  mode: PetMode
  bubblesEnabled: boolean
  soundEnabled: boolean
  copilotMode: 'resume_main' | 'standalone'
  seedPrompt?: { id: number; text: string; autoSend?: boolean } | null
  onConsumeSeed?: () => void
  onAskCopilot: (prompt: string, autoSend?: boolean) => void
  onChangeCopilotMode: (mode: 'resume_main' | 'standalone') => void
  onChangeMode: (mode: PetMode) => void
  onChangePersona: (persona: PetPersona) => void
  onToggleDeckExpanded: () => void
  onToggleRoaming: () => void
  onToggleBubbles: () => void
  onToggleSound: () => void
  onToggleSoundTo?: (enabled: boolean) => void
  onSelectTheme?: (mode: 'carbon' | 'obsidian' | 'light') => void
  onDockDefault: () => void
  onCollapse: () => void
  onOpenCommandPalette?: () => void
  onNewChat?: () => void
  isMobileSheet?: boolean
  sheetDetent?: 'half' | 'full'
  onChangeSheetDetent?: (detent: 'half' | 'full') => void
  onClose: () => void
}

const TAB_ORDER: readonly PetDeckTab[] = ['approvals', 'fleet', 'copilot', 'insights', 'pulse']

export function PetDeck({
  board,
  status,
  health,
  brain,
  persona,
  deckExpanded,
  liveLabel,
  activeTab,
  onSelectTab,
  layout,
  pageCtx,
  disabledPlugins,
  roaming,
  mode,
  bubblesEnabled,
  soundEnabled,
  copilotMode,
  seedPrompt,
  onConsumeSeed,
  onAskCopilot,
  onChangeCopilotMode,
  onChangeMode,
  onChangePersona,
  onToggleDeckExpanded,
  onToggleRoaming,
  onToggleBubbles,
  onToggleSound,
  onToggleSoundTo,
  onSelectTheme,
  onDockDefault,
  onCollapse,
  onOpenCommandPalette,
  onNewChat,
  isMobileSheet = false,
  sheetDetent = 'half',
  onChangeSheetDetent,
  onClose,
}: PetDeckProps) {
  const dragStartYRef = useRef<number | null>(null)
  const pendingCount = status.approvalsCount + status.needsPersonCount
  const runningCount = (board?.tickets?.running ?? 0) + status.directorBusyCount
  const pulseWarn = status.openCircuitsCount > 0 || status.state === 'alert' || Boolean(board?.paused)
  const insightWarnCount = health.insights.filter(i => i.severity === 'critical' || i.severity === 'warn').length
  const levelInfo = computePetLevel(brain.xp)
  const healthCls = health.tone === 'bad' ? 'is-bad' : health.tone === 'warn' ? 'is-warn' : ''

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = TAB_ORDER.indexOf(activeTab)
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      onSelectTab(TAB_ORDER[(idx + 1) % TAB_ORDER.length]!)
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      onSelectTab(TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length]!)
    }
  }

  const onHandleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    dragStartYRef.current = e.touches[0]?.clientY ?? null
  }
  const onHandleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const startY = dragStartYRef.current
    dragStartYRef.current = null
    if (startY === null) return
    const endY = e.changedTouches[0]?.clientY ?? startY
    const dy = endY - startY
    if (dy < -44) {
      onChangeSheetDetent?.('full')
    } else if (dy > 56) {
      if (sheetDetent === 'full') onChangeSheetDetent?.('half')
      else onClose()
    }
  }

  const content = (
    <>
      {isMobileSheet && (
        <div
          className="ghosyn-sheet-mask"
          aria-hidden="true"
          onClick={onClose}
          onPointerDown={e => e.stopPropagation()}
        />
      )}
      <section
        className={`ghosyn-pet__popover ghosyn-deck ${isMobileSheet ? `is-mobile-sheet is-detent-${sheetDetent}` : layout.vertClass}${deckExpanded && !isMobileSheet ? ' is-expanded' : ''}`}
        style={isMobileSheet ? undefined : {
          width: `${layout.width}px`,
          left: `${layout.leftOffset}px`,
          maxHeight: `${layout.maxHeight}px`,
        }}
        role={isMobileSheet ? 'dialog' : 'region'}
        aria-modal={isMobileSheet ? true : undefined}
        aria-label="Ghosyn 随身工作舱"
        onPointerDown={e => e.stopPropagation()}
      >
        {isMobileSheet && (
          <div
            className="ghosyn-sheet__handlebar"
            onTouchStart={onHandleTouchStart}
            onTouchEnd={onHandleTouchEnd}
          >
            <button
              type="button"
              className="ghosyn-sheet__grabber"
              aria-label={sheetDetent === 'half' ? '展开至全屏' : '收起至半屏'}
              onClick={() => onChangeSheetDetent?.(sheetDetent === 'half' ? 'full' : 'half')}
            />
            <div className="ghosyn-sheet__detents" role="group" aria-label="抽屉高度档位">
              <button
                type="button"
                className={sheetDetent === 'half' ? 'is-active' : undefined}
                onClick={() => onChangeSheetDetent?.('half')}
              >
                半屏
              </button>
              <button
                type="button"
                className={sheetDetent === 'full' ? 'is-active' : undefined}
                onClick={() => onChangeSheetDetent?.('full')}
              >
                全屏
              </button>
            </div>
          </div>
        )}
        {/* 第一段：常驻态势头（切换任意 Tab 均完整展示状态、健康分、摘要与活跃引擎） */}
      <div className="ghosyn-deck__head">
        <div className="ghosyn-pet__pophead">
          <span className="ghosyn-pet__statechip">
            <i className={`ghosyn-pet__dot is-${status.state}`} aria-hidden="true" />
            <span>{status.label}</span>
          </span>
          <div className="ghosyn-deck__headright">
            <button
              type="button"
              className={`ghosyn-deck__healthpill ${healthCls}`}
              title={`系统健康 ${health.score} 分（${health.grade} 级）· 点击查看智能诊断`}
              onClick={() => onSelectTab('insights')}
              style={{ border: 0, cursor: 'pointer' }}
            >
              {health.grade}·{health.score}
            </button>
            <span className="ghosyn-deck__lvbadge" title={`${levelInfo.title}（XP ${levelInfo.xp}）`}>
              Lv.{levelInfo.level}
            </span>
            <span className="ghosyn-pet__live">{liveLabel}</span>
            <button
              type="button"
              className="ghosyn-deck__x"
              title={deckExpanded ? '恢复紧凑宽度' : '展开宽幅工作舱'}
              aria-label={deckExpanded ? '恢复紧凑宽度' : '展开宽幅工作舱'}
              onClick={onToggleDeckExpanded}
            >
              {deckExpanded ? '⇤' : '⇥'}
            </button>
            <button
              type="button"
              className="ghosyn-deck__x"
              aria-label="收起工作舱"
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>

        <p className="ghosyn-pet__summary">{status.summary}</p>

        {status.engines.length > 0 && (
          <div className="ghosyn-pet__engines" aria-label="活跃执行引擎">
            {status.engines.map(eng => {
              const em = engineMeta(eng)
              return (
                <span key={eng} className="ghosyn-pet__eng">
                  <i className="ghosyn-deck__engdot" style={{ background: em.color }} aria-hidden="true" />
                  {eng}
                </span>
              )
            })}
          </div>
        )}
      </div>

      {/* 第二段：5-Tab 切换栏 + 可滚动业务区 */}
      <div
        className="ghosyn-deck__tabs is-five"
        role="tablist"
        aria-label="随身工作舱功能分区"
        onKeyDown={onTabKeyDown}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'approvals'}
          className={activeTab === 'approvals' ? 'ghosyn-deck__tab is-active' : 'ghosyn-deck__tab'}
          onClick={() => onSelectTab('approvals')}
        >
          <span>待办</span>
          {pendingCount > 0 && <i className="ghosyn-deck__tbadge is-warn">{pendingCount > 9 ? '9+' : pendingCount}</i>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'fleet'}
          className={activeTab === 'fleet' ? 'ghosyn-deck__tab is-active' : 'ghosyn-deck__tab'}
          onClick={() => onSelectTab('fleet')}
        >
          <span>工位</span>
          {runningCount > 0 && <i className="ghosyn-deck__tbadge is-run">{runningCount > 9 ? '9+' : runningCount}</i>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'copilot'}
          className={activeTab === 'copilot' ? 'ghosyn-deck__tab is-active' : 'ghosyn-deck__tab'}
          onClick={() => onSelectTab('copilot')}
        >
          <span>问 GY</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'insights'}
          className={activeTab === 'insights' ? 'ghosyn-deck__tab is-active' : 'ghosyn-deck__tab'}
          onClick={() => onSelectTab('insights')}
        >
          <span>洞察</span>
          {insightWarnCount > 0 && <i className={`ghosyn-deck__tbadge ${health.tone === 'bad' ? 'is-bad' : 'is-warn'}`}>{insightWarnCount > 9 ? '9+' : insightWarnCount}</i>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'pulse'}
          className={activeTab === 'pulse' ? 'ghosyn-deck__tab is-active' : 'ghosyn-deck__tab'}
          onClick={() => onSelectTab('pulse')}
        >
          <span>脉搏</span>
          {pulseWarn && <i className="ghosyn-deck__tbadge is-bad">!</i>}
        </button>
      </div>

      <div className="ghosyn-deck__body">
        {activeTab === 'approvals' && <ApprovalsTab board={board} onCloseDeck={onClose} />}
        {activeTab === 'fleet' && (
          <FleetTab board={board} disabledPlugins={disabledPlugins} onCloseDeck={onClose} />
        )}
        {activeTab === 'copilot' && (
          <MiniCopilotTab
            board={board}
            health={health}
            pageCtx={pageCtx}
            copilotMode={copilotMode}
            onChangeCopilotMode={onChangeCopilotMode}
            onSelectTab={onSelectTab}
            onChangeMode={onChangeMode}
            onToggleSoundTo={onToggleSoundTo}
            onSelectTheme={onSelectTheme}
            onOpenCommandPalette={onOpenCommandPalette}
            onNewChat={onNewChat}
            seedPrompt={seedPrompt}
            onConsumeSeed={onConsumeSeed}
            onCloseDeck={onClose}
          />
        )}
        {activeTab === 'insights' && (
          <InsightsTab
            board={board}
            health={health}
            brain={brain}
            persona={persona}
            onChangePersona={onChangePersona}
            onSelectTab={onSelectTab}
            onAskCopilot={prompt => onAskCopilot(prompt, false)}
            onCloseDeck={onClose}
          />
        )}
        {activeTab === 'pulse' && (
          <PulseTab
            board={board}
            disabledPlugins={disabledPlugins}
            mode={mode}
            bubblesEnabled={bubblesEnabled}
            soundEnabled={soundEnabled}
            onChangeMode={onChangeMode}
            onToggleBubbles={onToggleBubbles}
            onToggleSound={onToggleSound}
            onOpenCommandPalette={onOpenCommandPalette}
            onCloseDeck={onClose}
          />
        )}
      </div>

      {/* 第三段：固定底部操作栏（严格保持既有按钮文案与快捷键提示） */}
      <div className="ghosyn-pet__controls">
        <button type="button" className="ghosyn-pet__ctrlbtn" onClick={onToggleRoaming}>
          {roaming ? '停止巡游' : '开启巡游'}
        </button>
        <button type="button" className="ghosyn-pet__ctrlbtn" onClick={onDockDefault}>
          停靠默认角
        </button>
        <button type="button" className="ghosyn-pet__ctrlbtn" onClick={onCollapse}>
          最小化收起
        </button>
        <button
          type="button"
          className={mode === 'focus' ? 'ghosyn-pet__ctrlbtn is-on' : 'ghosyn-pet__ctrlbtn'}
          title="专注免打扰（静默气泡与声音、停止自动巡游）"
          onClick={() => onChangeMode(mode === 'focus' ? 'smart_roam' : 'focus')}
        >
          {mode === 'focus' ? '退出专注' : '专注'}
        </button>
      </div>
      </section>
    </>
  )

  if (isMobileSheet && typeof document !== 'undefined') {
    return createPortal(content, document.body)
  }
  return content
}
