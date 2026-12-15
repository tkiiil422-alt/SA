/**
 * 对话内交付物（Rich Artifacts）持久化存储：
 * - 元数据持久化至 SQLite `chat_artifacts` 表；
 * - 实际文件存储于 `stateDir/artifacts/<id>/<safeFilename>`，提供下载、沙箱预览与一键清理。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export type ArtifactKind =
  | 'html'
  | 'chart'
  | 'table'
  | 'csv'
  | 'xlsx'
  | 'pdf'
  | 'pptx'
  | 'svg'
  | 'image'
  | 'markdown'
  | 'code'
  | 'file'

export interface ArtifactRecord {
  id: string
  sessionId: string
  kind: ArtifactKind
  title: string
  filename: string
  mimeType: string
  byteSize: number
  previewData?: Record<string, unknown>
  summary?: string
  createdAt: string
}

export interface CreateArtifactInput {
  sessionId: string
  kind: ArtifactKind
  title: string
  filename: string
  mimeType: string
  content: Buffer | string
  previewData?: Record<string, unknown>
  summary?: string
}

const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024

export function sanitizeArtifactFilename(raw: string, fallback = 'artifact.txt'): string {
  const base = raw.trim().replace(/^.*[\\/]/, '').replace(/[\x00-\x1f<>:"|?*\\\/]+/g, '_').slice(0, 100)
  return base && base !== '.' && base !== '..' ? base : fallback
}

export class ArtifactStore {
  readonly rootDir: string

  constructor(
    private readonly db: DatabaseSync,
    stateDir: string,
  ) {
    this.rootDir = join(stateDir, 'artifacts')
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        preview_json TEXT NOT NULL DEFAULT '{}',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_artifacts_session_idx
        ON chat_artifacts (session_id, created_at DESC);
    `)
  }

  create(input: CreateArtifactInput): ArtifactRecord {
    const buf = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content, 'utf8')
    if (buf.byteLength > MAX_ARTIFACT_BYTES) {
      throw new Error(`交付物大小超过上限（最大 ${Math.round(MAX_ARTIFACT_BYTES / 1024 / 1024)}MB）`)
    }
    const id = `art_${randomBytes(6).toString('hex')}`
    const filename = sanitizeArtifactFilename(input.filename)
    const dir = join(this.rootDir, id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, filename), buf, { mode: 0o600 })
    const now = new Date().toISOString()
    const title = input.title.trim().slice(0, 120) || filename
    const summary = (input.summary ?? '').trim().slice(0, 400)
    const previewJson = JSON.stringify(input.previewData ?? {})

    this.db.prepare(`
      INSERT INTO chat_artifacts (
        id, session_id, kind, title, filename, mime_type, byte_size, preview_json, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.sessionId.trim(), input.kind, title, filename, input.mimeType, buf.byteLength, previewJson, summary, now)

    return {
      id,
      sessionId: input.sessionId.trim(),
      kind: input.kind,
      title,
      filename,
      mimeType: input.mimeType,
      byteSize: buf.byteLength,
      ...(input.previewData ? { previewData: input.previewData } : {}),
      ...(summary ? { summary } : {}),
      createdAt: now,
    }
  }

  get(id: string): ArtifactRecord | undefined {
    const row = this.db.prepare('SELECT * FROM chat_artifacts WHERE id = ?').get(id.trim()) as Record<string, unknown> | undefined
    return row ? this.rowToRecord(row) : undefined
  }

  readBytes(id: string): { record: ArtifactRecord; bytes: Buffer } | undefined {
    const rec = this.get(id)
    if (!rec) return undefined
    const filePath = join(this.rootDir, rec.id, rec.filename)
    if (!existsSync(filePath)) return undefined
    return { record: rec, bytes: readFileSync(filePath) }
  }

  filePath(id: string): string | undefined {
    const rec = this.get(id)
    if (!rec) return undefined
    const p = join(this.rootDir, rec.id, rec.filename)
    return existsSync(p) ? p : undefined
  }

  list(opts?: { sessionId?: string; kind?: ArtifactKind; limit?: number }): ArtifactRecord[] {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 40))
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (opts?.sessionId) {
      clauses.push('session_id = ?')
      params.push(opts.sessionId.trim())
    }
    if (opts?.kind) {
      clauses.push('kind = ?')
      params.push(opts.kind)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM chat_artifacts ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, limit) as Record<string, unknown>[]
    return rows.map(r => this.rowToRecord(r))
  }

  delete(id: string): boolean {
    const rec = this.get(id)
    if (!rec) return false
    const info = this.db.prepare('DELETE FROM chat_artifacts WHERE id = ?').run(rec.id)
    try { rmSync(join(this.rootDir, rec.id), { recursive: true, force: true }) } catch { /* ignore */ }
    return (info.changes ?? 0) > 0
  }

  private rowToRecord(row: Record<string, unknown>): ArtifactRecord {
    let previewData: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(String(row.preview_json ?? '{}')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        previewData = parsed as Record<string, unknown>
      }
    } catch { previewData = undefined }
    const summary = String(row.summary ?? '')
    return {
      id: String(row.id),
      sessionId: String(row.session_id ?? ''),
      kind: String(row.kind) as ArtifactKind,
      title: String(row.title),
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      byteSize: Number(row.byte_size ?? 0),
      ...(previewData ? { previewData } : {}),
      ...(summary ? { summary } : {}),
      createdAt: String(row.created_at),
    }
  }
}
