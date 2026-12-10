/**
 * 轻量无泄漏 Web Audio 提示音工具（AppShell 与 GhosynPet 共享，内置跨标签页防双响锁）。
 */

export type ChimeKind = 'attention' | 'success' | 'alert'

const CHIME_LOCK_KEY = 'sa-chime-lock-v1'
const CHIME_DEDUPE_MS = 1_800

function acquireChimeLock(dedupeKey: string): boolean {
  try {
    const now = Date.now()
    const raw = localStorage.getItem(CHIME_LOCK_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { key?: string; at?: number }
      if (parsed && typeof parsed.at === 'number' && now - parsed.at < CHIME_DEDUPE_MS) {
        if (!dedupeKey || parsed.key === dedupeKey) return false
      }
    }
    localStorage.setItem(CHIME_LOCK_KEY, JSON.stringify({ key: dedupeKey || 'default', at: now }))
    return true
  } catch {
    return true
  }
}

/** 播放极轻柔合成提示音并在播放完毕后立刻关闭 AudioContext，防止资源泄漏与多标签页重响。 */
export function playGentleChime(kind: ChimeKind = 'attention', dedupeKey?: string): void {
  if (typeof window === 'undefined') return
  if (dedupeKey && !acquireChimeLock(dedupeKey)) return
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const now = ctx.currentTime
    const notes: Array<{ freq: number; start: number; dur: number; gain: number }> = kind === 'success'
      ? [
          { freq: 587.33, start: 0, dur: 0.11, gain: 0.045 },
          { freq: 880, start: 0.1, dur: 0.14, gain: 0.05 },
        ]
      : kind === 'alert'
        ? [
            { freq: 520, start: 0, dur: 0.11, gain: 0.055 },
            { freq: 440, start: 0.12, dur: 0.13, gain: 0.05 },
          ]
        : [{ freq: 660, start: 0, dur: 0.16, gain: 0.055 }]

    for (const n of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(n.freq, now + n.start)
      gain.gain.setValueAtTime(n.gain, now + n.start)
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + n.start)
      osc.stop(now + n.start + n.dur + 0.01)
    }
    window.setTimeout(() => { void ctx.close().catch(() => {}) }, 360)
  } catch { /* 忽略浏览器自动播放策略限制 */ }
}
