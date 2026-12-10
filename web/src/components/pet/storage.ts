/**
 * Ghosyn 悬浮宠物本地持久化（v1 -> v2 平滑兼容，仍复用 `ghosyn.pet.state.v1` 键名以保持旧测试与存量数据零迁移成本）
 * 并提供跨标签页 `storage` 事件同步支持。
 */
import type { GhosynPetPersistedState, PetMode, PetPerchSide } from './types'

export const PET_STORAGE_KEY = 'ghosyn.pet.state.v1'

const VALID_MODES = new Set<PetMode>(['smart_roam', 'docked', 'focus'])
const VALID_PERCH = new Set<PetPerchSide>(['none', 'left', 'right'])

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

/** 订阅其他标签页对宠物偏好（如专注免打扰、声音开关、巡游开关）的变更。 */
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
