/**
 * Durable project rows on the runtime's SQLite database.
 *
 * Same database as the ledger and choices: the schema is created on construction (`CREATE TABLE IF NOT EXISTS`) and
 * every method is a fast, synchronous statement. Upload staging metadata is not stored here; it lives beside the
 * `.part` files so an interrupted upload can be resumed after a restart.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'

export type ProjectStatus = 'uploading' | 'extracting' | 'ready' | 'failed'
/** 项目工作区挂载模式：`copy` 独立副本、`direct` 直接改原件、`worktree` Git 并发隔离分支。 */
export type ProjectMode = 'copy' | 'direct' | 'worktree'
/** 项目来源类型：网页压缩包上传、GitHub 同步、宿主机本地导入。 */
export type ProjectSourceType = 'upload' | 'github' | 'local'

const parseMode = (raw?: string): ProjectMode => (raw === 'direct' ? 'direct' : raw === 'worktree' ? 'worktree' : 'copy')
const parseSourceType = (raw?: string | null, sourceName?: string): ProjectSourceType => {
  if (raw === 'github' || raw === 'local' || raw === 'upload') return raw
  if (sourceName?.startsWith('github:')) return 'github'
  if (sourceName === 'local-sync') return 'local'
  return 'upload'
}

export interface ProjectRecord {
  id: string
  name: string
  sourceName: string
  sourceType?: ProjectSourceType
  githubRepo?: string
  githubBranch?: string
  lastSyncedAt?: string
  lastCommit?: string
  archiveBytes: number
  files: number
  bytes: number
  status: ProjectStatus
  error?: string
  warnings: string[]
  createdAt: string
  updatedAt: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'upload',
  github_repo TEXT,
  github_branch TEXT,
  last_synced_at TEXT,
  last_commit TEXT,
  archive_bytes INTEGER NOT NULL DEFAULT 0,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_projects (
  trigger_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_projects (
  ticket_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_projects_project ON ticket_projects(project_id);
`

interface Row {
  id: string
  name: string
  source_name: string
  source_type?: string | null
  github_repo?: string | null
  github_branch?: string | null
  last_synced_at?: string | null
  last_commit?: string | null
  archive_bytes: number
  files: number
  bytes: number
  status: string
  error: string | null
  warnings_json: string
  created_at: string
  updated_at: string
}

function toRecord(row: Row): ProjectRecord {
  let warnings: string[] = []
  try {
    const parsed = JSON.parse(row.warnings_json) as unknown
    if (Array.isArray(parsed)) warnings = parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    warnings = []
  }
  const sourceType = parseSourceType(
    row.source_type === 'upload' && row.source_name === 'local-sync' ? undefined : row.source_type,
    row.source_name,
  )
  return {
    id: row.id,
    name: row.name,
    sourceName: row.source_name,
    sourceType,
    ...(row.github_repo ? { githubRepo: row.github_repo } : {}),
    ...(row.github_branch ? { githubBranch: row.github_branch } : {}),
    ...(row.last_synced_at ? { lastSyncedAt: row.last_synced_at } : {}),
    ...(row.last_commit ? { lastCommit: row.last_commit } : {}),
    archiveBytes: Number(row.archive_bytes),
    files: Number(row.files),
    bytes: Number(row.bytes),
    status: row.status as ProjectStatus,
    ...(row.error === null || row.error === '' ? {} : { error: row.error }),
    warnings,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** CRUD for `projects` plus the trigger and ticket associations the runtime needs before a ticket exists. */
export class ProjectStore {
  private readonly db: DatabaseSync
  private readonly insertRow: StatementSync
  private readonly selectRow: StatementSync
  private readonly selectAll: StatementSync
  private readonly updateRow: StatementSync
  private readonly deleteRow: StatementSync
  private readonly upsertPending: StatementSync
  private readonly selectPending: StatementSync
  private readonly deletePending: StatementSync
  private readonly upsertTicket: StatementSync
  private readonly selectTicket: StatementSync
  private readonly selectDirect: StatementSync
  private readonly deleteRefs: StatementSync
  private readonly deletePendingRefs: StatementSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(SCHEMA)
    // 兼容旧版 SQLite 数据库：增量补齐 GitHub 同步元数据列与工单模式列
    const projectCols = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]
    const missingProjectCols: Array<[string, string]> = [
      ['source_type', "TEXT NOT NULL DEFAULT 'upload'"],
      ['github_repo', 'TEXT'],
      ['github_branch', 'TEXT'],
      ['last_synced_at', 'TEXT'],
      ['last_commit', 'TEXT'],
    ]
    for (const [col, def] of missingProjectCols) {
      if (!projectCols.some(c => c.name === col)) {
        db.exec(`ALTER TABLE projects ADD COLUMN ${col} ${def}`)
      }
    }
    // Older databases predate the per-ticket mode: add the column with the old behaviour (`copy`) as default.
    for (const table of ['pending_projects', 'ticket_projects']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      if (!columns.some(column => column.name === 'mode')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN mode TEXT NOT NULL DEFAULT 'copy'`)
      }
    }
    this.insertRow = db.prepare(`
      INSERT INTO projects (
        id, name, source_name, source_type, github_repo, github_branch, last_synced_at, last_commit,
        archive_bytes, files, bytes, status, error, warnings_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.selectRow = db.prepare('SELECT * FROM projects WHERE id = ?')
    this.selectAll = db.prepare('SELECT * FROM projects ORDER BY created_at DESC')
    this.updateRow = db.prepare(`
      UPDATE projects SET
        name = ?, source_name = ?, source_type = ?, github_repo = ?, github_branch = ?,
        last_synced_at = ?, last_commit = ?, files = ?, bytes = ?, status = ?, error = ?,
        warnings_json = ?, updated_at = ?
      WHERE id = ?
    `)
    this.deleteRow = db.prepare('DELETE FROM projects WHERE id = ?')
    this.upsertPending = db.prepare(`
      INSERT INTO pending_projects (trigger_id, project_id, mode) VALUES (?, ?, ?)
      ON CONFLICT(trigger_id) DO UPDATE SET project_id = excluded.project_id, mode = excluded.mode
    `)
    this.selectPending = db.prepare('SELECT project_id, mode FROM pending_projects WHERE trigger_id = ?')
    this.deletePending = db.prepare('DELETE FROM pending_projects WHERE trigger_id = ?')
    this.upsertTicket = db.prepare(`
      INSERT INTO ticket_projects (ticket_id, project_id, created_at, mode) VALUES (?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET project_id = excluded.project_id, mode = excluded.mode
    `)
    this.selectTicket = db.prepare('SELECT project_id, mode FROM ticket_projects WHERE ticket_id = ?')
    this.selectDirect = db.prepare("SELECT ticket_id FROM ticket_projects WHERE project_id = ? AND mode = 'direct'")
    this.deleteRefs = db.prepare('DELETE FROM ticket_projects WHERE project_id = ?')
    this.deletePendingRefs = db.prepare('DELETE FROM pending_projects WHERE project_id = ?')
  }

  insert(record: ProjectRecord): void {
    const resolvedSourceType = record.sourceType ?? parseSourceType(undefined, record.sourceName)
    this.insertRow.run(
      record.id,
      record.name,
      record.sourceName,
      resolvedSourceType,
      record.githubRepo ?? null,
      record.githubBranch ?? null,
      record.lastSyncedAt ?? null,
      record.lastCommit ?? null,
      record.archiveBytes,
      record.files,
      record.bytes,
      record.status,
      record.error ?? null,
      JSON.stringify(record.warnings),
      record.createdAt,
      record.updatedAt,
    )
  }

  update(id: string, patch: {
    name?: string
    sourceName?: string
    sourceType?: ProjectSourceType
    githubRepo?: string | null
    githubBranch?: string | null
    lastSyncedAt?: string | null
    lastCommit?: string | null
    files?: number
    bytes?: number
    status?: ProjectStatus
    error?: string | null
    warnings?: string[]
    updatedAt: string
  }): void {
    const current = this.get(id)
    if (current === undefined) return
    this.updateRow.run(
      patch.name ?? current.name,
      patch.sourceName ?? current.sourceName,
      patch.sourceType ?? current.sourceType ?? parseSourceType(undefined, patch.sourceName ?? current.sourceName),
      patch.githubRepo === undefined ? (current.githubRepo ?? null) : patch.githubRepo,
      patch.githubBranch === undefined ? (current.githubBranch ?? null) : patch.githubBranch,
      patch.lastSyncedAt === undefined ? (current.lastSyncedAt ?? null) : patch.lastSyncedAt,
      patch.lastCommit === undefined ? (current.lastCommit ?? null) : patch.lastCommit,
      patch.files ?? current.files,
      patch.bytes ?? current.bytes,
      patch.status ?? current.status,
      patch.error === undefined ? (current.error ?? null) : patch.error,
      JSON.stringify(patch.warnings ?? current.warnings),
      patch.updatedAt,
      id,
    )
  }

  get(id: string): ProjectRecord | undefined {
    const row = this.selectRow.get(id) as Row | undefined
    return row === undefined ? undefined : toRecord(row)
  }

  list(): ProjectRecord[] {
    return (this.selectAll.all() as unknown as Row[]).map(toRecord)
  }

  delete(id: string): void {
    this.deleteRow.run(id)
    this.deleteRefs.run(id)
    this.deletePendingRefs.run(id)
  }

  /** Remember which project a trigger asked for (and how), before the ticket exists. */
  setPending(triggerId: string, projectId: string, mode: ProjectMode = 'copy'): void {
    this.upsertPending.run(triggerId, projectId, mode)
  }

  /** The first associated project among a ticket's triggers, if any. */
  pendingFor(triggerIds: readonly string[]): string | undefined {
    return this.pendingEntry(triggerIds)?.projectId
  }

  /** The first pending project and its mode among a ticket's triggers. */
  pendingEntry(triggerIds: readonly string[]): { projectId: string; mode: ProjectMode } | undefined {
    for (const triggerId of triggerIds) {
      const row = this.selectPending.get(triggerId) as { project_id?: string; mode?: string } | undefined
      if (row?.project_id !== undefined) return { projectId: row.project_id, mode: parseMode(row.mode) }
    }
    return undefined
  }

  clearPending(triggerIds: readonly string[]): void {
    for (const triggerId of triggerIds) this.deletePending.run(triggerId)
  }

  bindTicket(ticketId: string, projectId: string, at: string, mode: ProjectMode = 'copy'): void {
    this.upsertTicket.run(ticketId, projectId, at, mode)
  }

  projectForTicket(ticketId: string): string | undefined {
    return this.ticketEntry(ticketId)?.projectId
  }

  ticketEntry(ticketId: string): { projectId: string; mode: ProjectMode } | undefined {
    const row = this.selectTicket.get(ticketId) as { project_id?: string; mode?: string } | undefined
    if (row?.project_id === undefined) return undefined
    return { projectId: row.project_id, mode: parseMode(row.mode) }
  }

  /** Tickets that were launched with the library tree of this project mounted directly. */
  directTickets(projectId: string): string[] {
    return (this.selectDirect.all(projectId) as { ticket_id: string }[]).map(row => row.ticket_id)
  }
}
