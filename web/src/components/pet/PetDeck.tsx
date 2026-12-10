/**
 * Ghosyn 随身工作舱主壳（PetDeck）：
 * 采用三段式稳定布局，严格保障所有历史测试契约：
 * 1. 顶部常驻态势摘要（状态灯 + 标签 + live/轮询 + summary + 活跃引擎胶囊，切任何 Tab 均常驻可见）
 * 2. 中部 4-Tab 原地运维工作区（待办 / 工位 / 问 SA / 脉搏）
 * 3. 底部固定控制条（保留「停止巡游 / 开启巡游」「停靠默认角」「最小化收起」精确文案 + 专注免打扰快捷切换）
 */
import { engineMeta } from '../../engine-meta'
import type { LiveBoardSnapshot } from '../../../../src/shared/api-types.ts'
import type { PetDeckTab, PetMode, PetPageContext, PetStatusView } from './types'
import { ApprovalsTab } from './tabs/ApprovalsTab'
import { FleetTab } from './tabs/FleetTab'
import { MiniCopilotTab } from './tabs/MiniCopilotTab'
import { PulseTab } from './tabs/PulseTab'

export interface PetDeckProps {
  board?: LiveBoardSnapshot
  status: PetStatusView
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
  seedPrompt?: { id: number; text: string } | null
  onConsumeSeed?: () => void
  onChangeCopilotMode: (mode: 'resume_main' | 'standalone') => void
  onChangeMode: (mode: PetMode) => void
  onToggleRoaming: () => void
  onToggleBubbles: () => void
  onToggleSound: () => void
  onDockDefault: () => void
  onCollapse: () => void
  onOpenCommandPalette?: () => void
  onClose: () => void
}

export function PetDeck({
  board,
  status,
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
  onChangeCopilotMode,
  onChangeMode,
  onToggleRoaming,
  onToggleBubbles,
  onToggleSound,
  onDockDefault,
  onCollapse,
  onOpenCommandPalette,
  onClose,
}: PetDeckProps) {
  const pendingCount = status.approvalsCount + status.needsPersonCount
  const runningCount = (board?.tickets?.running ?? 0) + status.directorBusyCount
  const pulseWarn = status.openCircuitsCount > 0 || status.state === 'alert' || Boolean(board?.paused)

  return (
    <section
      className={`ghosyn-pet__popover ghosyn-deck ${layout.vertClass}`}
      style={{
        width: `${layout.width}px`,
        left: `${layout.leftOffset}px`,
        maxHeight: `${layout.maxHeight}px`,
      }}
      role="region"
      aria-label="Ghosyn 随身工作舱"
      onPointerDown={e => e.stopPropagation()}
    >
      {/* 第一段：常驻态势头（切换任意 Tab 均完整展示状态、摘要与活跃引擎） */}
      <div className="ghosyn-deck__head">
        <div className="ghosyn-pet__pophead">
          <span className="ghosyn-pet__statechip">
            <i className={`ghosyn-pet__dot is-${status.state}`} aria-hidden="true" />
            <span>{status.label}</span>
          </span>
          <div className="ghosyn-deck__headright">
            <span className="ghosyn-pet__live">{liveLabel}</span>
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

      {/* 第二段：4-Tab 切换栏 + 可滚动业务区 */}
      <div className="ghosyn-deck__tabs" role="tablist" aria-label="随身工作舱功能分区">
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
          <span>问 SA</span>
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
            pageCtx={pageCtx}
            copilotMode={copilotMode}
            onChangeCopilotMode={onChangeCopilotMode}
            seedPrompt={seedPrompt}
            onConsumeSeed={onConsumeSeed}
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
  )
}
