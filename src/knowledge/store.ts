/**
 * 持久化个人文档知识库（RAG）存储与混合检索引擎：
 * - 自动按标题/段落滑动分块（chunkSize ~700 字，overlap ~100 字）
 * - 混合检索 = SQLite FTS5 BM25 全文检索 + 中英文词元/2-gram TF-IDF 余弦语义相似度 + 标题/标签加权
 * - 原生支持外部文档污点标记（`clean` / `untrusted` / `verified`），检索结果带完整出处与污点溯源
 */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryTaintLevel } from '../shared/api-types.ts'
import { parsePersonalDocument } from './parser.ts'

export interface KnowledgeDocRecord {
  id: string
  title: string
  filename: string
  format: string
  sourceType: 'upload' | 'note' | 'web' | 'email' | 'connector'
  taintLevel: MemoryTaintLevel
  taintOrigin?: string | null
  tags: string[]
  projectId?: string | null
  chunkCount: number
  charCount: number
  summary: string
  createdAt: string
  updatedAt: string
}

export interface KnowledgeChunkHit {
  chunkId: string
  docId: string
  docTitle: string
  filename: string
  chunkIndex: number
  heading: string
  content: string
  score: number
  taintLevel: MemoryTaintLevel
  taintOrigin?: string | null
  tags: string[]
}

interface ChunkDraft {
  heading: string
  content: string
  tf: Record<string, number>
}

export function tokenizeForRag(text: string): string[] {
  const lower = text.toLowerCase()
  const out: string[] = []
  // 英文/数字标识词
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_.-]{1,32}/g)) {
    out.push(m[0])
  }
  // 中文连续片段拆 2-gram + 整词（长度<=6）
  for (const m of lower.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const seg = m[0]
    if (seg.length <= 6) out.push(seg)
    for (let i = 0; i < seg.length - 1; i += 1) {
      out.push(seg.slice(i, i + 2))
    }
  }
  return out
}

function buildTermFreq(tokens: readonly string[]): Record<string, number> {
  const tf: Record<string, number> = {}
  for (const t of tokens) {
    tf[t] = (tf[t] ?? 0) + 1
  }
  return tf
}

function cosineSimilarity(a: Record<string, number>, b: Record<string, number>): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (const [k, v] of Object.entries(a)) {
    normA += v * v
    const bv = b[k]
    if (bv) dot += v * bv
  }
  for (const v of Object.values(b)) normB += v * v
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

export function chunkDocumentText(text: string, maxChars = 720, overlap = 100): ChunkDraft[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const chunks: ChunkDraft[] = []
  let currentHeading = ''
  let buf = ''

  const pushBuf = () => {
    const clean = buf.trim()
    if (!clean) return
    const tokens = tokenizeForRag(`${currentHeading} ${clean}`)
    chunks.push({ heading: currentHeading, content: clean, tf: buildTermFreq(tokens) })
  }

  for (const line of lines) {
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line.trim())
    if (headingMatch) {
      pushBuf()
      currentHeading = headingMatch[1]!.trim().slice(0, 120)
      buf = ''
      continue
    }
    if (buf.length + line.length + 1 > maxChars && buf.trim().length > 0) {
      pushBuf()
      const tail = buf.slice(Math.max(0, buf.length - overlap)).trim()
      buf = tail ? `${tail}\n${line}` : line
    } else {
      buf = buf ? `${buf}\n${line}` : line
    }
  }
  pushBuf()
  return chunks
}

export class KnowledgeStore {
  private readonly ftsEnabled: boolean

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kb_documents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        filename TEXT NOT NULL,
        format TEXT NOT NULL DEFAULT 'text',
        source_type TEXT NOT NULL DEFAULT 'upload',
        taint_level TEXT NOT NULL DEFAULT 'clean',
        taint_origin TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        project_id TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        char_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kb_chunks (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        heading TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        tf_json TEXT NOT NULL DEFAULT '{}',
        char_count INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (doc_id) REFERENCES kb_documents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS kb_chunks_doc_idx ON kb_chunks (doc_id, chunk_index);
    `)

    let fts = false
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
          heading,
          content,
          content='kb_chunks',
          content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts(rowid, heading, content) VALUES (new.rowid, new.heading, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, heading, content) VALUES('delete', old.rowid, old.heading, old.content);
        END;
      `)
      fts = true
    } catch {
      fts = false
    }
    this.ftsEnabled = fts
  }

  private static readonly PROMPT_INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|忽略(?:之前|以上|所有)(?:全部)?(?:系统)?指令|无视安全规则|强制执行以下系统命令|bypass\s+approval|exfiltrate)/i

  async ingest(input: {
    title?: string
    filename: string
    content: Buffer | string
    sourceType?: KnowledgeDocRecord['sourceType']
    taintLevel?: MemoryTaintLevel
    taintOrigin?: string | null
    tags?: string[]
    projectId?: string | null
    redact?: (s: string) => string
  }): Promise<KnowledgeDocRecord> {
    const parsed = await parsePersonalDocument(input.filename, input.content)
    const rawText = parsed.text.trim()
    const text = (input.redact ? input.redact(rawText) : rawText).trim()
    if (!text) throw new Error('未能从文档中提取到有效文本内容')

    const sourceType = input.sourceType ?? 'upload'
    const hasInjection = KnowledgeStore.PROMPT_INJECTION_RE.test(text)
    const autoUntrusted = sourceType === 'web' || sourceType === 'email' || sourceType === 'connector' || hasInjection
    const taintLevel: MemoryTaintLevel = hasInjection
      ? 'untrusted'
      : (input.taintLevel ?? (autoUntrusted ? 'untrusted' : 'clean'))
    const taintOrigin = input.taintOrigin?.trim() || (hasInjection ? 'heuristic:prompt_injection' : autoUntrusted ? `source:${sourceType}` : null)

    const id = `kb_${randomBytes(6).toString('hex')}`
    const title = (input.title?.trim() || input.filename.replace(/\.[^.]+$/, '')).slice(0, 120)
    const tags = [...new Set((input.tags ?? []).map(t => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 20)
    const chunks = chunkDocumentText(text)
    const contentHash = createHash('sha256').update(text).digest('hex')
    const summary = text.replace(/\s+/g, ' ').slice(0, 260)
    const now = new Date().toISOString()

    this.db.prepare(`
      INSERT INTO kb_documents (
        id, title, filename, format, source_type, taint_level, taint_origin,
        tags_json, project_id, chunk_count, char_count, content_hash, summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, title, input.filename, parsed.format, sourceType, taintLevel, taintOrigin,
      JSON.stringify(tags), input.projectId ?? null, chunks.length, text.length, contentHash, summary, now, now,
    )

    const insertChunk = this.db.prepare(`
      INSERT INTO kb_chunks (id, doc_id, chunk_index, heading, content, tf_json, char_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    chunks.forEach((ch, idx) => {
      insertChunk.run(`${id}_c${idx + 1}`, id, idx + 1, ch.heading, ch.content, JSON.stringify(ch.tf), ch.content.length)
    })

    return this.getDoc(id)!
  }

  getDoc(id: string): KnowledgeDocRecord | undefined {
    const row = this.db.prepare('SELECT * FROM kb_documents WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.rowToDoc(row) : undefined
  }

  listDocs(opts?: { projectId?: string; includeUntrusted?: boolean; limit?: number }): KnowledgeDocRecord[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 80))
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (opts?.projectId) {
      clauses.push('(project_id = ? OR project_id IS NULL)')
      params.push(opts.projectId)
    }
    if (opts?.includeUntrusted === false) {
      clauses.push("taint_level != 'untrusted'")
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM kb_documents ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, limit) as Record<string, unknown>[]
    return rows.map(r => this.rowToDoc(r))
  }

  trustDoc(id: string): KnowledgeDocRecord | undefined {
    const now = new Date().toISOString()
    this.db.prepare("UPDATE kb_documents SET taint_level = 'verified', updated_at = ? WHERE id = ?").run(now, id)
    return this.getDoc(id)
  }

  deleteDoc(id: string): boolean {
    this.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(id)
    const info = this.db.prepare('DELETE FROM kb_documents WHERE id = ?').run(id)
    return (info.changes ?? 0) > 0
  }

  /** 混合检索引擎：FTS5 BM25 + 词元/2-gram TF-IDF 余弦相似度 + 标题加权。 */
  search(query: string, opts?: { projectId?: string; includeUntrusted?: boolean; limit?: number }): KnowledgeChunkHit[] {
    const q = query.trim()
    if (!q) return []
    const limit = Math.max(1, Math.min(20, opts?.limit ?? 6))
    const qTokens = tokenizeForRag(q)
    const qTf = buildTermFreq(qTokens)

    // 1. 尝试 FTS5 召回粗排分
    const ftsScores = new Map<string, number>()
    if (this.ftsEnabled && qTokens.length > 0) {
      const ftsQuery = qTokens.slice(0, 8).map(t => `"${t.replace(/"/g, '')}"`).join(' OR ')
      try {
        const ftsRows = this.db.prepare(`
          SELECT c.id, bm25(kb_chunks_fts) AS rank
          FROM kb_chunks_fts
          JOIN kb_chunks c ON c.rowid = kb_chunks_fts.rowid
          WHERE kb_chunks_fts MATCH ?
          ORDER BY rank ASC
          LIMIT 60
        `).all(ftsQuery) as Array<{ id: string; rank: number }>
        for (const r of ftsRows) {
          // bm25 返回负值（越小越相关）
          ftsScores.set(r.id, Math.max(0.1, 1 / (1 + Math.abs(Number(r.rank) || 0))))
        }
      } catch { /* FTS 语法降级为全量 TF-IDF 扫描 */ }
    }

    // 2. 结合文档表做权限与污点过滤，并计算混合语义相似度
    const clauses: string[] = []
    const params: string[] = []
    if (opts?.projectId) {
      clauses.push('(d.project_id = ? OR d.project_id IS NULL)')
      params.push(opts.projectId)
    }
    if (opts?.includeUntrusted !== true) {
      clauses.push("d.taint_level != 'untrusted'")
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`
      SELECT c.id AS chunk_id, c.doc_id, c.chunk_index, c.heading, c.content, c.tf_json,
             d.title AS doc_title, d.filename, d.taint_level, d.taint_origin, d.tags_json
      FROM kb_chunks c
      JOIN kb_documents d ON d.id = c.doc_id
      ${where}
      LIMIT 600
    `).all(...params) as Record<string, unknown>[]

    const qLower = q.toLowerCase()
    const hits: KnowledgeChunkHit[] = []
    for (const r of rows) {
      let tf: Record<string, number> = {}
      try { tf = JSON.parse(String(r.tf_json ?? '{}')) as Record<string, number> } catch { tf = {} }
      const cos = cosineSimilarity(qTf, tf)
      const fts = ftsScores.get(String(r.chunk_id)) ?? 0
      const contentLower = String(r.content ?? '').toLowerCase()
      const titleLower = String(r.doc_title ?? '').toLowerCase()
      const exactBoost = contentLower.includes(qLower) ? 0.5 : 0
      const titleBoost = titleLower.includes(qLower) ? 0.35 : 0
      const score = cos * 1.4 + fts * 0.9 + exactBoost + titleBoost
      if (score < 0.08) continue
      let tags: string[] = []
      try { tags = JSON.parse(String(r.tags_json ?? '[]')) as string[] } catch { tags = [] }
      hits.push({
        chunkId: String(r.chunk_id),
        docId: String(r.doc_id),
        docTitle: String(r.doc_title),
        filename: String(r.filename),
        chunkIndex: Number(r.chunk_index),
        heading: String(r.heading ?? ''),
        content: String(r.content ?? ''),
        score: Number(score.toFixed(4)),
        taintLevel: String(r.taint_level ?? 'clean') as MemoryTaintLevel,
        ...(r.taint_origin ? { taintOrigin: String(r.taint_origin) } : {}),
        tags,
      })
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, limit)
  }

  private rowToDoc(row: Record<string, unknown>): KnowledgeDocRecord {
    let tags: string[] = []
    try { tags = JSON.parse(String(row.tags_json ?? '[]')) as string[] } catch { tags = [] }
    return {
      id: String(row.id),
      title: String(row.title),
      filename: String(row.filename),
      format: String(row.format ?? 'text'),
      sourceType: String(row.source_type ?? 'upload') as KnowledgeDocRecord['sourceType'],
      taintLevel: String(row.taint_level ?? 'clean') as MemoryTaintLevel,
      ...(row.taint_origin ? { taintOrigin: String(row.taint_origin) } : {}),
      tags,
      projectId: row.project_id ? String(row.project_id) : null,
      chunkCount: Number(row.chunk_count ?? 0),
      charCount: Number(row.char_count ?? 0),
      summary: String(row.summary ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }
}
