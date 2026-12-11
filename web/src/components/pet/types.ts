/**
 * Ghosyn 悬浮小宠物（Ambient Ops Copilot）核心类型定义。
 */
import type { LiveBoardSnapshot } from '../../../../src/shared/api-types.ts'
import type { ToolCategory } from '../../engine-meta'

export type GhosynPetState =
  | 'paused'
  | 'alert'
  | 'needs_person'
  | 'multi_running'
  | 'running'
  | 'idle'

export type GhosynPetSubstate =
  | 'none'
  | 'director_thinking'
  | 'tool_term'
  | 'tool_edit'
  | 'tool_read'
  | 'tool_search'
  | 'tool_web'
  | 'tool_agent'
  | 'approval_high_risk'
  | 'approval_secret'
  | 'approval_mission'
  | 'approval_evolution'
  | 'circuit_open'
  | 'host_hot'
  | 'budget_warn'

export type GhosynPetAction =
  | 'idle'
  | 'curious'
  | 'walk'
  | 'work'
  | 'dash'
  | 'wave'
  | 'panic'
  | 'sleep'
  | 'celebrate'
  | 'happy'

export type GhosynPetFacing = 'left' | 'right'

export type PetDeckTab = 'approvals' | 'fleet' | 'copilot' | 'pulse' | 'insights'

export type PetMode = 'smart_roam' | 'docked' | 'focus'

export type PetPerchSide = 'none' | 'left' | 'right'

export type PetPersona = 'pro' | 'cheerful' | 'architect'

export interface GhosynPetPersistedState {
  version?: 2
  x: number
  y: number
  docked: boolean
  collapsed: boolean
  roaming?: boolean
  perched?: PetPerchSide
  mode?: PetMode
  bubblesEnabled?: boolean
  soundEnabled?: boolean
  copilotMode?: 'resume_main' | 'standalone'
  persona?: PetPersona
  deckExpanded?: boolean
}

export interface PetStatusView {
  state: GhosynPetState
  substate: GhosynPetSubstate
  label: string
  summary: string
  badge?: string
  engines: string[]
  engineIds: string[]
  primaryHref: string
  primaryLabel: string
  activeTool?: string
  activeToolCat?: ToolCategory
  approvalsCount: number
  needsPersonCount: number
  directorBusyCount: number
  openCircuitsCount: number
}

export interface RoamProfile {
  canRoam: boolean
  speedPxPerSec: number
  minDwellMs: number
  maxDwellMs: number
  stepRangePx: [number, number]
}

export interface PetPageContext {
  hash: string
  routeKey: string
  pageLabel: string
  focusedTicketId?: string
  isDirectorPage: boolean
  isWorkbenchPage: boolean
  quickPrompts: Array<{ label: string; prompt: string; zeroToken?: boolean }>
}

export interface PetBubbleItem {
  id: string
  eventKey: string
  text: string
  tone: 'info' | 'success' | 'warn' | 'error'
  interactive?: boolean
  actionLabel?: string
  targetTab?: PetDeckTab
  targetHref?: string
  durationMs: number
}

export type PetInsightActionKind =
  | 'reset_circuits'
  | 'open_tab'
  | 'navigate'
  | 'ask_copilot'
  | 'rerun_schedule'
  | 'reconnect_channel'
  | 'retry_ticket'
  | 'resume_pause'

export interface PetInsight {
  id: string
  severity: 'critical' | 'warn' | 'info' | 'tip'
  category: 'model' | 'approval' | 'host' | 'budget' | 'ticket' | 'schedule' | 'channel' | 'ops'
  title: string
  detail: string
  actionLabel: string
  actionKind: PetInsightActionKind
  actionPayload?: string
}

export interface PetHealthReport {
  score: number
  grade: 'S' | 'A' | 'B' | 'C' | 'D'
  tone: 'ok' | 'warn' | 'bad'
  summary: string
  insights: PetInsight[]
}

export interface PetActivityItem {
  id: string
  at: string
  kind: 'approval' | 'ask' | 'heal' | 'dispatch' | 'pet' | 'intent'
  text: string
}

export interface PetBrainProfile {
  xp: number
  stats: {
    approvals: number
    asks: number
    heals: number
    dispatches: number
    pets: number
  }
  routeHits: Record<string, number>
  activities: PetActivityItem[]
}

export type PetLocalIntent =
  | { kind: 'navigate'; href: string; label: string }
  | { kind: 'theme'; mode: 'carbon' | 'obsidian' | 'light'; label: string }
  | { kind: 'pet_mode'; mode: PetMode; label: string }
  | { kind: 'toggle_sound'; enabled: boolean; label: string }
  | { kind: 'open_tab'; tab: PetDeckTab; label: string }
  | { kind: 'open_cmd'; label: string }
  | { kind: 'new_chat'; label: string }
  | { kind: 'reset_circuits'; label: string }
  | { kind: 'briefing'; label: string }
  | { kind: 'clear_chat'; label: string }
  | { kind: 'quick_dispatch'; prompt: string; label: string }

export interface GhosynPetProps {
  kbOpen?: boolean
  modalOpen?: boolean
  routeKey?: string
  hash?: string
  isTicketDetail?: boolean
  disabledPlugins?: ReadonlySet<string>
  onOpenCommandPalette?: () => void
  onNewChat?: () => void
  onSelectTheme?: (mode: 'carbon' | 'obsidian' | 'light') => void
}

export interface BoardDiffResult {
  celebrate: boolean
  celebrateText?: string
  chimeKind?: 'attention' | 'success' | 'alert'
  chimeKey?: string
  bubbles: PetBubbleItem[]
  guideHref?: string
}

export type PetBoardSnapshot = LiveBoardSnapshot
