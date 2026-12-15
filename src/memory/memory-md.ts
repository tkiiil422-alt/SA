/**
 * 人类可读、可编辑、可导出的 `Memory.md` 双向视图引擎：
 * - `renderMemoryMd()`：将 SQLite 中的长期记忆按分组渲染为结构化 Markdown 文档（隐藏污点隔离条目，仅附隔离计数提示）
 * - `parseAndSyncMemoryMd()`：解析主人编辑后的 Markdown，按元注释 `<!-- mem:id=... -->` 与标题做精准增改同步，支持 `dryRun` 差异预览
 */
import type { MemoryKind, MemoryRecord, MemoryScope, MemoryStore } from './store.ts'

export interface MemoryMdSyncResult {
  dryRun: boolean
  created: Array<{ id?: string; title: string; kind: MemoryKind; scope: MemoryScope }>
  updated: Array<{ id: string; title: string }>
  archived: Array<{ id: string; title: string }>
  unchanged: number
  warnings: string[]
}

const SECTION_DEFS: ReadonlyArray<{ heading: string; kind: MemoryKind; scopeHint: MemoryScope }> = [
  { heading: '核心偏好与习惯', kind: 'preference', scopeHint: 'user' },
  { heading: '事实与背景知识', kind: 'fact', scopeHint: 'user' },
  { heading: '架构与重要决策', kind: 'decision', scopeHint: 'project' },
  { heading: '避坑指南与教训', kind: 'pitfall', scopeHint: 'project' },
  { heading: '任务复盘沉淀', kind: 'retro', scopeHint: 'project' },
]

function kindForHeading(heading: string): { kind: MemoryKind; defaultScope: MemoryScope } {
  const h = heading.trim()
  for (const s of SECTION_DEFS) {
    if (h.includes(s.heading)) return { kind: s.kind, defaultScope: s.scopeHint }
  }
  if (/偏好|习惯|preference/i.test(h)) return { kind: 'preference', defaultScope: 'user' }
  if (/决策|decision/i.test(h)) return { kind: 'decision', defaultScope: 'user' }
  if (/避坑|教训|pitfall/i.test(h)) return { kind: 'pitfall', defaultScope: 'user' }
  if (/复盘|retro/i.test(h)) return { kind: 'retro', defaultScope: 'user' }
  return { kind: 'fact', defaultScope: 'user' }
}

function isEligibleForMemoryMd(r: MemoryRecord): boolean {
  return (r.status ?? 'active') === 'active'
    && !r.supersededBy
    && r.taintLevel !== 'untrusted'
    && r.audience !== 'quarantine'
    && !(typeof r.ownerKey === 'string' && r.ownerKey.startsWith('bot:'))
    && !(typeof r.projectId === 'string' && r.projectId.startsWith('bot:'))
}

/** 将长期记忆库渲染为人类可读可编辑的 `Memory.md`。 */
export function renderMemoryMd(
  records: readonly MemoryRecord[],
  opts?: { quarantinedCount?: number; exportedAt?: Date },
): string {
  const active = records.filter(isEligibleForMemoryMd)
  const lines: string[] = [
    '# Memory.md — Ghosyn 个人长期记忆全景',
    '',
    `> 导出时间：${(opts?.exportedAt ?? new Date()).toISOString()} · 有效记忆：${active.length} 条${opts?.quarantinedCount ? ` · 已隔离污点记忆：${opts.quarantinedCount} 条（需在隔离审查区单独核验）` : ''}`,
    '> 你可以直接编辑下方任意条目（保留 `<!-- mem:... -->` 注释即可原地更新，新增 `### 标题` 条目将自动入库）。',
    '',
  ]

  for (const sec of SECTION_DEFS) {
    const group = active
      .filter(r => r.kind === sec.kind)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
    lines.push(`## ${sec.heading}`)
    lines.push('')
    if (group.length === 0) {
      lines.push('_（暂无条目，可在此下方新增 `### 标题` 与正文）_')
      lines.push('')
      continue
    }
    for (const item of group) {
      const metaParts = [
        `id=${item.id}`,
        `scope=${item.scope}`,
        `kind=${item.kind}`,
        ...(item.projectId ? [`projectId=${item.projectId}`] : []),
        ...(item.pinned ? ['pinned=true'] : []),
        ...(item.tags.length > 0 ? [`tags=${item.tags.join(',')}`] : []),
      ]
      lines.push(`### ${item.title}`)
      lines.push(`<!-- mem:${metaParts.join(' ')} -->`)
      lines.push(item.content.trim())
      lines.push('')
    }
  }

  return lines.join('\n').trimEnd() + '\n'
}

interface ParsedMdItem {
  id?: string
  scope: MemoryScope
  kind: MemoryKind
  projectId?: string
  pinned?: boolean
  tags?: string[]
  title: string
  content: string
}

export function parseMemoryMd(markdown: string): { items: ParsedMdItem[]; warnings: string[] } {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let currentKind: MemoryKind = 'fact'
  let currentScope: MemoryScope = 'user'
  let cur: ParsedMdItem | null = null
  const contentBuf: string[] = []
  const items: ParsedMdItem[] = []
  const warnings: string[] = []

  const flush = () => {
    if (!cur) return
    const body = contentBuf.join('\n').trim()
    contentBuf.length = 0
    if (!body || body.startsWith('_（暂无条目')) {
      warnings.push(`条目「${cur.title}」正文为空，已跳过`)
    } else {
      items.push({ ...cur, content: body })
    }
    cur = null
  }

  for (const rawLine of lines) {
    const h2 = /^##\s+(.+)$/.exec(rawLine.trim())
    if (h2) {
      flush()
      const mapped = kindForHeading(h2[1]!)
      currentKind = mapped.kind
      currentScope = mapped.defaultScope
      continue
    }
    const h3 = /^###\s+(.+)$/.exec(rawLine.trim())
    if (h3) {
      flush()
      cur = {
        title: h3[1]!.trim().slice(0, 160),
        kind: currentKind,
        scope: currentScope,
        content: '',
      }
      continue
    }
    if (!cur) continue
    const metaMatch = /^<!--\s*mem:(.+?)\s*-->$/.exec(rawLine.trim())
    if (metaMatch && contentBuf.length === 0) {
      const tokens = metaMatch[1]!.split(/\s+/).filter(Boolean)
      for (const tok of tokens) {
        const eq = tok.indexOf('=')
        if (eq <= 0) continue
        const k = tok.slice(0, eq).trim()
        const v = tok.slice(eq + 1).trim()
        if (k === 'id' && v) cur.id = v
        else if (k === 'scope' && (v === 'user' || v === 'project' || v === 'ticket')) cur.scope = v
        else if (k === 'kind' && (v === 'preference' || v === 'fact' || v === 'pitfall' || v === 'decision' || v === 'retro')) cur.kind = v
        else if (k === 'projectId' && v) cur.projectId = v
        else if (k === 'pinned') cur.pinned = v === 'true'
        else if (k === 'tags' && v) cur.tags = v.split(',').map(t => t.trim()).filter(Boolean)
      }
      continue
    }
    contentBuf.push(rawLine)
  }
  flush()

  return { items, warnings }
}

/** 将编辑后的 `Memory.md` 同步回 `MemoryStore`（支持 dryRun 差异预览与可选归档已删条目）。 */
export function parseAndSyncMemoryMd(
  markdown: string,
  store: MemoryStore,
  opts: { redact?: (s: string) => string; dryRun?: boolean; archiveMissing?: boolean } = {},
): MemoryMdSyncResult {
  const redact = opts.redact ?? (s => s)
  const dryRun = opts.dryRun === true
  const { items, warnings } = parseMemoryMd(markdown)
  const existingList = store.list({ limit: 500 }).items.filter(isEligibleForMemoryMd)
  const byId = new Map(existingList.map(r => [r.id, r]))
  const seenIds = new Set<string>()

  const created: MemoryMdSyncResult['created'] = []
  const updated: MemoryMdSyncResult['updated'] = []
  const archived: MemoryMdSyncResult['archived'] = []
  let unchanged = 0

  for (const entry of items) {
    const cleanTitle = redact(entry.title).trim()
    const cleanContent = redact(entry.content).trim()
    // 若用户未指定 projectId 且 scope 为 project，自动回退为 user 避免进入隔离区
    const effectiveScope: MemoryScope = entry.scope === 'project' && !entry.projectId ? 'user' : entry.scope
    if (entry.id && byId.has(entry.id)) {
      seenIds.add(entry.id)
      const prev = byId.get(entry.id)!
      const nextPinned = entry.pinned === true
      const nextTags = entry.tags ?? []
      const tagsChanged = nextTags.length !== prev.tags.length || nextTags.some((t, idx) => t !== prev.tags[idx])
      const scopeChanged = prev.scope !== effectiveScope || (prev.projectId ?? undefined) !== (entry.projectId ?? undefined)
      const changed = prev.title !== cleanTitle
        || prev.content.trim() !== cleanContent
        || prev.kind !== entry.kind
        || prev.pinned !== nextPinned
        || tagsChanged
        || scopeChanged
      if (!changed) {
        unchanged += 1
        continue
      }
      if (!dryRun) {
        store.update(entry.id, {
          title: cleanTitle,
          content: cleanContent,
          kind: entry.kind,
          scope: effectiveScope,
          projectId: entry.projectId ?? null,
          pinned: nextPinned,
          tags: nextTags,
        })
      }
      updated.push({ id: entry.id, title: cleanTitle })
    } else {
      let createdId: string | undefined
      if (!dryRun) {
        const saved = store.save({
          scope: effectiveScope,
          kind: entry.kind,
          ...(entry.projectId ? { projectId: entry.projectId } : {}),
          title: cleanTitle,
          content: cleanContent,
          ...(entry.tags ? { tags: entry.tags } : {}),
          ...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
          source: 'user',
        })
        createdId = saved.id
        seenIds.add(saved.id)
      }
      created.push({ ...(createdId ? { id: createdId } : {}), title: cleanTitle, kind: entry.kind, scope: effectiveScope })
    }
  }

  if (opts.archiveMissing === true) {
    for (const old of existingList) {
      if (!seenIds.has(old.id)) {
        if (!dryRun) {
          store.revoke(old.id, { reason: '从 Memory.md 双向视图移除', source: 'user' })
        }
        archived.push({ id: old.id, title: old.title })
      }
    }
  }

  return { dryRun, created, updated, archived, unchanged, warnings }
}
