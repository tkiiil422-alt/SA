/**
 * Ghosyn 悬浮宠物本地持久化：
 * - `ghosyn.pet.state.v1`：核心位置/模式/开关契约（与旧测试及存量数据 100% 零迁移兼容）
 * - `ghosyn.pet.brain.v1`：宠物成长档案、经验等级、交互统计、常访页面与行动时间线
 * - `ghosyn.pet.copilot.v1`：随身副驾最近对话缓存（切 Tab 或刷新后无损衔接）
 * - 提供跨标签页 `storage` 事件同步支持。
 */
import type {
  GhosynPetPersistedState,
  PetActivityItem,
  PetBrainProfile,
  PetMode,
  PetPerchSide,
  PetPersona,
} from './types'

export const PET_STORAGE_KEY = 'ghosyn.pet.state.v1'
export const PET_BRAIN_STORAGE_KEY = 'ghosyn.pet.brain.v1'
export const PET_COPILOT_CACHE_KEY = 'ghosyn.pet.copilot.v1'

const VALID_MODES = new Set<PetMode>(['smart_roam', 'docked', 'focus'])
const VALID_PERCH = new Set<PetPerchSide>(['none', 'left', 'right'])
const VALID_PERSONA = new Set<PetPersona>(['pro', 'cheerful', 'architect'])

export function readPersistedPetState(): GhosynPetPersistedState | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(PET_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<GhosynPetPersistedState>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
    if (!Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null
    const roaming = typeof parsed.roaming === 'boolean' ? parsed.roaming : true
    const mode: PetMode = parsed.mode && VALID_MODES.has(parsed.mode)
      ? parsed.mode
      : (roaming ? 'smart_roam' : 'docked')
    const perched: PetPerchSide = parsed.perched && VALID_PERCH.has(parsed.perched) ? parsed.perched : 'none'
    const persona: PetPersona = parsed.persona && VALID_PERSONA.has(parsed.persona) ? parsed.persona : 'pro'
    return {
      version: 2,
      x: parsed.x,
      y: parsed.y,
      docked: Boolean(parsed.docked),
      collapsed: Boolean(parsed.collapsed),
      roaming,
      perched,
      mode,
      bubblesEnabled: parsed.bubblesEnabled !== false,
      soundEnabled: Boolean(parsed.soundEnabled),
      copilotMode: parsed.copilotMode === 'standalone' ? 'standalone' : 'resume_main',
      persona,
      deckExpanded: Boolean(parsed.deckExpanded),
    }
  } catch {
    return null
  }
}

export function writePersistedPetState(state: GhosynPetPersistedState): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PET_STORAGE_KEY, JSON.stringify({ ...state, version: 2 }))
  } catch { /* 忽略隐私模式或配额限制 */ }
}

/** 订阅其他标签页对宠物偏好（如专注免打扰、声音开关、巡游开关、人设）的变更。 */
export function subscribeCrossTabPetState(onSync: (next: GhosynPetPersistedState) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (ev: StorageEvent) => {
    if (ev.key !== PET_STORAGE_KEY || !ev.newValue) return
    const next = readPersistedPetState()
    if (next) onSync(next)
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}

export function defaultBrainProfile(): PetBrainProfile {
  return {
    xp: 0,
    stats: { approvals: 0, asks: 0, heals: 0, dispatches: 0, pets: 0 },
    routeHits: {},
    activities: [],
  }
}

export function readPetBrainProfile(): PetBrainProfile {
  if (typeof window === 'undefined') return defaultBrainProfile()
  try {
    const raw = window.localStorage.getItem(PET_BRAIN_STORAGE_KEY)
    if (!raw) return defaultBrainProfile()
    const parsed = JSON.parse(raw) as Partial<PetBrainProfile>
    return {
      xp: typeof parsed.xp === 'number' && Number.isFinite(parsed.xp) ? Math.max(0, parsed.xp) : 0,
      stats: {
        approvals: Number(parsed.stats?.approvals) || 0,
        asks: Number(parsed.stats?.asks) || 0,
        heals: Number(parsed.stats?.heals) || 0,
        dispatches: Number(parsed.stats?.dispatches) || 0,
        pets: Number(parsed.stats?.pets) || 0,
      },
      routeHits: parsed.routeHits && typeof parsed.routeHits === 'object' ? parsed.routeHits : {},
      activities: Array.isArray(parsed.activities) ? parsed.activities.slice(0, 18) : [],
    }
  } catch {
    return defaultBrainProfile()
  }
}

export function writePetBrainProfile(profile: PetBrainProfile): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PET_BRAIN_STORAGE_KEY, JSON.stringify({
      ...profile,
      activities: profile.activities.slice(0, 18),
    }))
  } catch { /* ignore */ }
}

export function recordPetBrainEvent(
  kind: PetActivityItem['kind'],
  text: string,
  xpGain = 10,
): PetBrainProfile {
  const cur = readPetBrainProfile()
  const stats = { ...cur.stats }
  if (kind === 'approval') stats.approvals += 1
  else if (kind === 'ask') stats.asks += 1
  else if (kind === 'heal') stats.heals += 1
  else if (kind === 'dispatch') stats.dispatches += 1
  else if (kind === 'pet') stats.pets += 1
  const entry: PetActivityItem = {
    id: `pa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    kind,
    text: text.slice(0, 80),
  }
  const next: PetBrainProfile = {
    ...cur,
    xp: cur.xp + Math.max(0, xpGain),
    stats,
    activities: [entry, ...cur.activities].slice(0, 18),
  }
  writePetBrainProfile(next)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ghosyn-pet-brain-updated', { detail: next }))
  }
  return next
}

export function recordPetRouteVisit(routeKey: string): void {
  if (!routeKey) return
  const cur = readPetBrainProfile()
  const hits = { ...cur.routeHits, [routeKey]: (cur.routeHits[routeKey] || 0) + 1 }
  writePetBrainProfile({ ...cur, routeHits: hits })
}

export interface CachedCopilotMsg {
  id: string
  role: 'user' | 'assistant'
  text: string
  error?: boolean
}

export function readCachedCopilotMessages(): CachedCopilotMsg[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.sessionStorage.getItem(PET_COPILOT_CACHE_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.slice(-14) : []
  } catch {
    return []
  }
}

export function writeCachedCopilotMessages(messages: CachedCopilotMsg[]): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(PET_COPILOT_CACHE_KEY, JSON.stringify(messages.slice(-14)))
  } catch { /* ignore */ }
}
