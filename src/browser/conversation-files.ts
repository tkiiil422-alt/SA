import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const maxFile = 5 * 1024 * 1024
const day = 24 * 60 * 60 * 1000
const idHash = (sessionId: string) => createHash('sha256').update(sessionId).digest('hex')
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const metadata = 'id, name, origin, size, sha256, expires AS expiresAt'
const perConversation = 12

export class FileLimit extends Error {}

export function validName(name: string): boolean {
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,79}\.(?:pdf|png|jpe?g|txt|json|csv)$/iu.test(name)
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(name)
    && !/[a-z0-9_-]{30,}| \./i.test(name)
}

function validBytes(name: string, type: string, data: Buffer): boolean {
  if (!data.length || data.length > maxFile || !validName(name)) return false
  const ext = name.split('.').pop()!.toLowerCase()
  const matches = (...types: string[]) => type === 'application/octet-stream' || types.includes(type)
  if (ext === 'pdf') return matches('application/pdf') && data.subarray(0, 5).equals(Buffer.from('%PDF-'))
    && data.subarray(-1024).includes('%%EOF')
  if (ext === 'png') return matches('image/png') && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  if (ext === 'jpg' || ext === 'jpeg') return matches('image/jpeg') && data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return false }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|^\s*(?:<|MZ|#!)/.test(text)) return false
  if (ext === 'json') {
    if (!matches('application/json', 'text/json')) return false
    try { JSON.parse(text); return true } catch { return false }
  }
  if (ext === 'csv') return matches('text/csv', 'text/plain')
    && !/(?:^|[,;\r\n\t])[ "'\t]*[=+@-]/.test(text)
  return ext === 'txt' && matches('text/plain')
}

// No web name becomes a path. This private, bounded cache is outside all project worktrees.
export class ConversationFiles {
  private db?: DatabaseSync
  private timer?: NodeJS.Timeout
  private closed = false
  private readonly folder: string
  private readonly path: string
  constructor(stateDir: string, private readonly now = Date.now) {
    this.folder = join(stateDir, 'browser-files-v1')
    this.path = join(this.folder, 'files.sqlite')
    // On restart purge expired files even if nobody opens the drawer.
    if (stateDir && existsSync(this.path)) {
      try { this.open() } catch { this.close() }
    }
  }

  private open() {
    if (this.closed) throw new Error()
    if (!this.db) {
      mkdirSync(this.folder, { recursive: true, mode: 0o700 })
      const folder = lstatSync(this.folder)
      if (!folder.isDirectory() || folder.isSymbolicLink() || (process.platform !== 'win32' && (folder.mode & 0o077))) throw new Error()
      const file = lstatSync(this.path, { throwIfNoEntry: false })
      if (file) {
        if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1) throw new Error()
      }
      this.db = new DatabaseSync(this.path)
      this.db.exec(`PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS receipts (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, origin TEXT NOT NULL,
          size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL, body BLOB NOT NULL
        )`)
      this.timer = setInterval(() => {
        try { this.prune() } catch { /* next access rechecks expiry */ }
      }, 5 * 60_000)
      this.timer.unref()
    }
    this.prune()
    return this.db
  }

  private prune() {
    this.db?.prepare('DELETE FROM receipts WHERE expires <= ?').run(this.now())
  }

  add(sessionId: string, name: string, origin: string, type: string, data: Buffer) {
    if (!validBytes(name, type, data)) throw new Error()
    const db = this.open()
    const owner = idHash(sessionId)
    const item = { id: randomUUID(), name, origin, size: data.length, sha256: sha(data), expiresAt: this.now() + day }
    // Test quotas and write in one statement, including when two browser workers share the cache.
    const added = db.prepare(`INSERT INTO receipts (id, owner, name, origin, size, sha256, expires, body)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT count(*) FROM receipts WHERE owner=?) < ?
        AND (SELECT coalesce(sum(size),0) FROM receipts WHERE owner=?) + ? <= ?
        AND (SELECT count(*) FROM receipts) < 64
        AND (SELECT coalesce(sum(size),0) FROM receipts) + ? <= ?`)
      .run(item.id, owner, item.name, origin, item.size, item.sha256, item.expiresAt, data,
        owner, perConversation, owner, item.size, 4 * maxFile, item.size, 20 * maxFile)
    if (!added.changes) throw new FileLimit()
    return item
  }

  list(sessionId: string) {
    if (!this.db && !existsSync(this.path)) return []
    return this.open().prepare('SELECT ' + metadata + ' FROM receipts WHERE owner=? AND expires>? ORDER BY rowid DESC')
      .all(idHash(sessionId), this.now())
  }

  read(sessionId: string, id: string) {
    if (!this.db && !existsSync(this.path)) return
    const item = this.open().prepare('SELECT name, sha256, body FROM receipts WHERE owner=? AND id=? AND expires>?')
      .get(idHash(sessionId), id, this.now())
    if (!item || typeof item.name !== 'string' || !validName(item.name) || !(item.body instanceof Uint8Array)
      || item.body.byteLength > maxFile || sha(item.body) !== item.sha256) return
    return { name: item.name, body: item.body }
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    this.db?.close()
    this.db = undefined
  }
}
