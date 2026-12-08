/**
 * 工单启动偏好持久化存储（`ticket_launch_prefs`）。
 *
 * 在 `ask()` 阶段按 `triggerId` 先行登记执行引擎、模型、思考等级与宿主机自定义目录；
 * 工单创建成功后通过 `bindTicket(triggerId, ticketId)` 绑定，支持运行中/追问/交接更新、
 * 24h 自动清理未建单孤儿记录，以及历史工单无记录时的默认 `{ runnerId: 'pi' }` 回退。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import { normalizePermissionMode } from './cli-compat.ts'

export interface TicketLaunchPrefs {
  triggerId: string
  ticketId?: string
  runnerId: string
  model?: string
  thinkingLevel?: ThinkingLevel
  permissionMode?: RunnerPermissionMode
  customDir?: string
  createdAt: string
  updatedAt: string
}

export interface TicketLaunchPrefsPatch {
  runnerId?: string
  /** 传入 `null` 表示显式清除模型覆盖；`undefined` 表示保持原值。 */
  model?: string | null
  /** 传入 `null` 表示显式清除思考等级；`undefined` 表示保持原值。 */
  thinkingLevel?: ThinkingLevel | null
  /** 传入 `null` 表示显式清除执行权限覆盖；`undefined` 表示保持原值。 */
  permissionMode?: RunnerPermissionMode | null
  /** 传入 `null` 表示显式清除自定义目录；`undefined` 表示保持原值。 */
  customDir?: string | null
}

interface PrefsRow {
  trigger_id: string
  ticket_id: string | null
  runner_id: string
  model: string | null
  thinking_level: string | null
  permission_mode: string | null
  custom_dir: string | null
  created_at: string
  updated_at: string
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
])

const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000
const CLEANUP_THROTTLE_MS = 10 * 60 * 1000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ticket_launch_prefs (
  trigger_id TEXT PRIMARY KEY,
  ticket_id TEXT,
  runner_id TEXT NOT NULL DEFAULT 'pi',
  model TEXT,
  thinking_level TEXT,
  custom_dir TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_launch_prefs_ticket ON ticket_launch_prefs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_ticket_launch_prefs_orphan ON ticket_launch_prefs(ticket_id, created_at);
`

function normalizeThinkingLevel(raw: string | null | undefined): ThinkingLevel | undefined {
  if (!raw) return undefined
  return VALID_THINKING_LEVELS.has(raw) ? (raw as ThinkingLevel) : undefined
}

export class TicketLaunchPrefsStore {
  private readonly now: () => Date
  private lastCleanupMs = 0

  constructor(private readonly db: DatabaseSync, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date())
    this.db.exec(SCHEMA)
    this.ensureColumns()
    this.cleanupOrphans()
  }

  private ensureColumns(): void {
    const cols = this.db.prepare('PRAGMA table_info(ticket_launch_prefs)').all() as Array<{ name?: string }>
    const existing = new Set(cols.map(c => c.name).filter((n): n is string => typeof n === 'string'))
    if (!existing.has('permission_mode')) {
      this.db.exec('ALTER TABLE ticket_launch_prefs ADD COLUMN permission_mode TEXT')
    }
  }

  private rowToPrefs(row: PrefsRow): TicketLaunchPrefs {
    const thinkingLevel = normalizeThinkingLevel(row.thinking_level)
    const permissionMode = normalizePermissionMode(row.permission_mode)
    return {
      triggerId: row.trigger_id,
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      runnerId: row.runner_id || 'pi',
      ...(row.model ? { model: row.model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(row.custom_dir ? { customDir: row.custom_dir } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** 在 `ask()` 受理阶段按 `triggerId` 登记启动偏好。 */
  setByTrigger(input: {
    triggerId: string
    runnerId?: string
    model?: string | null
    thinkingLevel?: ThinkingLevel | null
    permissionMode?: RunnerPermissionMode | null
    customDir?: string | null
  }): TicketLaunchPrefs {
    const nowDate = this.now()
    const nowIso = nowDate.toISOString()
    if (nowDate.getTime() - this.lastCleanupMs >= CLEANUP_THROTTLE_MS) {
      this.cleanupOrphans()
    }
    const runnerId = input.runnerId?.trim() || 'pi'
    const model = input.model?.trim() || null
    const thinkingLevel = input.thinkingLevel && VALID_THINKING_LEVELS.has(input.thinkingLevel) ? input.thinkingLevel : null
    const permissionMode = normalizePermissionMode(input.permissionMode) ?? null
    const customDir = input.customDir?.trim() || null

    this.db.prepare(`
      INSERT INTO ticket_launch_prefs (trigger_id, ticket_id, runner_id, model, thinking_level, permission_mode, custom_dir, created_at, updated_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trigger_id) DO UPDATE SET
        runner_id = excluded.runner_id,
        model = excluded.model,
        thinking_level = excluded.thinking_level,
        permission_mode = excluded.permission_mode,
        custom_dir = excluded.custom_dir,
        updated_at = excluded.updated_at
    `).run(input.triggerId, runnerId, model, thinkingLevel, permissionMode, customDir, nowIso, nowIso)

    return this.getByTriggerId(input.triggerId)!
  }

  /** 工单创建成功后绑定 `ticketId`。 */
  bindTicket(triggerId: string, ticketId: string): void {
    const nowIso = this.now().toISOString()
    const res = this.db.prepare(`
      UPDATE ticket_launch_prefs
      SET ticket_id = ?, updated_at = ?
      WHERE trigger_id = ?
    `).run(ticketId, nowIso, triggerId)
    if (Number(res.changes ?? 0) === 0) {
      this.db.prepare(`
        INSERT OR IGNORE INTO ticket_launch_prefs (trigger_id, ticket_id, runner_id, model, thinking_level, custom_dir, created_at, updated_at)
        VALUES (?, ?, 'pi', NULL, NULL, NULL, ?, ?)
      `).run(triggerId, ticketId, nowIso, nowIso)
    }
  }

  getByTriggerId(triggerId: string): TicketLaunchPrefs | undefined {
    const row = this.db.prepare('SELECT * FROM ticket_launch_prefs WHERE trigger_id = ? LIMIT 1')
      .get(triggerId) as PrefsRow | undefined
    return row ? this.rowToPrefs(row) : undefined
  }

  getByTicketId(ticketId: string, fallbackTriggerId?: string): TicketLaunchPrefs | undefined {
    const byTicket = this.db.prepare('SELECT * FROM ticket_launch_prefs WHERE ticket_id = ? LIMIT 1')
      .get(ticketId) as PrefsRow | undefined
    if (byTicket) return this.rowToPrefs(byTicket)
    if (fallbackTriggerId) return this.getByTriggerId(fallbackTriggerId)
    return undefined
  }

  /** 读取工单有效启动偏好；历史工单无记录时平滑回退默认 `{ runnerId: 'pi' }`。 */
  getEffective(ticketId: string, fallbackTriggerId?: string): {
    runnerId: string
    model?: string
    thinkingLevel?: ThinkingLevel
    permissionMode?: RunnerPermissionMode
    customDir?: string
  } {
    const found = this.getByTicketId(ticketId, fallbackTriggerId)
    if (!found) return { runnerId: 'pi' }
    return {
      runnerId: found.runnerId,
      ...(found.model ? { model: found.model } : {}),
      ...(found.thinkingLevel ? { thinkingLevel: found.thinkingLevel } : {}),
      ...(found.permissionMode ? { permissionMode: found.permissionMode } : {}),
      ...(found.customDir ? { customDir: found.customDir } : {}),
    }
  }

  /** 更新已存在工单的启动偏好（若为无历史记录的旧工单且传入 `fallbackTriggerId`，会自动补建记录）。 */
  updateByTicketId(
    ticketId: string,
    patch: TicketLaunchPrefsPatch,
    fallbackTriggerId?: string,
  ): TicketLaunchPrefs | undefined {
    const nowIso = this.now().toISOString()
    const current = this.getByTicketId(ticketId, fallbackTriggerId)
    if (!current) {
      if (!fallbackTriggerId) return undefined
      const runnerId = patch.runnerId?.trim() || 'pi'
      const model = patch.model === null ? null : (patch.model?.trim() || null)
      const thinkingLevel = patch.thinkingLevel === null
        ? null
        : (patch.thinkingLevel && VALID_THINKING_LEVELS.has(patch.thinkingLevel) ? patch.thinkingLevel : null)
      const permissionMode = patch.permissionMode === null ? null : (normalizePermissionMode(patch.permissionMode) ?? null)
      const customDir = patch.customDir === null ? null : (patch.customDir?.trim() || null)
      this.db.prepare(`
        INSERT OR REPLACE INTO ticket_launch_prefs (trigger_id, ticket_id, runner_id, model, thinking_level, permission_mode, custom_dir, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(fallbackTriggerId, ticketId, runnerId, model, thinkingLevel, permissionMode, customDir, nowIso, nowIso)
      return this.getByTicketId(ticketId, fallbackTriggerId)
    }

    const nextRunnerId = patch.runnerId?.trim() || current.runnerId || 'pi'
    const nextModel = patch.model === undefined ? (current.model ?? null) : (patch.model?.trim() || null)
    const nextThinking = patch.thinkingLevel === undefined
      ? (current.thinkingLevel ?? null)
      : (patch.thinkingLevel && VALID_THINKING_LEVELS.has(patch.thinkingLevel) ? patch.thinkingLevel : null)
    const nextPerm = patch.permissionMode === undefined
      ? (current.permissionMode ?? null)
      : (normalizePermissionMode(patch.permissionMode) ?? null)
    const nextCustomDir = patch.customDir === undefined ? (current.customDir ?? null) : (patch.customDir?.trim() || null)

    this.db.prepare(`
      UPDATE ticket_launch_prefs
      SET ticket_id = COALESCE(ticket_id, ?),
          runner_id = ?,
          model = ?,
          thinking_level = ?,
          permission_mode = ?,
          custom_dir = ?,
          updated_at = ?
      WHERE trigger_id = ?
    `).run(ticketId, nextRunnerId, nextModel, nextThinking, nextPerm, nextCustomDir, nowIso, current.triggerId)

    return this.getByTriggerId(current.triggerId)
  }

  /** 删除工单时同步清理其启动偏好记录。 */
  deleteByTicketId(ticketId: string, triggerId?: string): void {
    if (triggerId) {
      this.db.prepare('DELETE FROM ticket_launch_prefs WHERE ticket_id = ? OR trigger_id = ?').run(ticketId, triggerId)
      return
    }
    this.db.prepare('DELETE FROM ticket_launch_prefs WHERE ticket_id = ?').run(ticketId)
  }

  /** 清理超过 `maxAgeMs`（默认 24 小时）仍未绑定工单的孤儿 `triggerId` 记录。 */
  cleanupOrphans(maxAgeMs = ORPHAN_TTL_MS): number {
    const nowMs = this.now().getTime()
    this.lastCleanupMs = nowMs
    const cutoff = new Date(nowMs - Math.max(0, maxAgeMs)).toISOString()
    const res = this.db.prepare('DELETE FROM ticket_launch_prefs WHERE ticket_id IS NULL AND created_at < ?').run(cutoff)
    return Number(res.changes ?? 0)
  }
}
