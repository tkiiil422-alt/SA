/**
 * 代码 Diff 审查 2.0 组件：
 * - Unified / Side-by-Side 双视图切换（窄屏横向平滑滚动不挤压）
 * - 按文件折叠、长上下文智能折叠（20 行增量展开）与按需单文件完整加载（解除 160KB 截断）
 * - 代码行下方内联评论线程（新增 / 回复 / 编辑 / 解决 / 重开 / 删除）
 */
import { useMemo, useState } from 'react'
import { get, post } from '../../api'
import { ago } from '../../hooks'
import { toast } from '../../ui'
import type {
  TicketDiffFile,
  TicketFileDiffResponse,
  TicketReviewComment,
} from '../../../../src/shared/api-types.ts'

export interface ParsedDiffLine {
  file: string
  oldLine: number
  newLine: number
  kind: 'header' | 'hunk' | 'add' | 'del' | 'ctx'
  text: string
}

export interface DiffFileBlock {
  file: string
  lines: ParsedDiffLine[]
}

export function parseDiffByFile(diff: string): DiffFileBlock[] {
  const lines = diff.split('\n')
  const blocks: DiffFileBlock[] = []
  let cur: DiffFileBlock | null = null
  let oldLine = 0
  let newLine = 0

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(raw)
      const file = m ? m[1]! : ''
      cur = { file, lines: [] }
      blocks.push(cur)
      oldLine = 0
      newLine = 0
      continue
    }
    if (!cur) continue
    if (
      raw.startsWith('+++ ')
      || raw.startsWith('--- ')
      || raw.startsWith('new file mode')
      || raw.startsWith('deleted file mode')
      || raw.startsWith('index ')
      || raw.startsWith('similarity index')
      || raw.startsWith('rename ')
    ) {
      continue
    }
    if (raw.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      oldLine = m ? Number(m[1]) : 1
      newLine = m ? Number(m[2]) : 1
      cur.lines.push({ file: cur.file, oldLine, newLine, kind: 'hunk', text: raw })
    } else if (raw.startsWith('+')) {
      cur.lines.push({ file: cur.file, oldLine: 0, newLine, kind: 'add', text: raw })
      newLine += 1
    } else if (raw.startsWith('-')) {
      cur.lines.push({ file: cur.file, oldLine, newLine: Math.max(1, newLine), kind: 'del', text: raw })
      oldLine += 1
    } else if (raw.startsWith('Binary files ')) {
      cur.lines.push({ file: cur.file, oldLine: 0, newLine: 0, kind: 'header', text: raw })
    } else {
      cur.lines.push({ file: cur.file, oldLine, newLine: Math.max(1, newLine), kind: 'ctx', text: raw })
      if (oldLine > 0) oldLine += 1
      if (newLine > 0) newLine += 1
    }
  }
  return blocks
}

interface SplitRow {
  left?: ParsedDiffLine
  right?: ParsedDiffLine
  anchorLine: number
  file: string
}

function buildSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const ln = lines[i]!
    if (ln.kind === 'hunk' || ln.kind === 'header' || ln.kind === 'ctx') {
      rows.push({ left: ln, right: ln, anchorLine: ln.newLine, file: ln.file })
      i += 1
      continue
    }
    const dels: ParsedDiffLine[] = []
    const adds: ParsedDiffLine[] = []
    while (i < lines.length && lines[i]!.kind === 'del') {
      dels.push(lines[i]!)
      i += 1
    }
    while (i < lines.length && lines[i]!.kind === 'add') {
      adds.push(lines[i]!)
      i += 1
    }
    const maxLen = Math.max(dels.length, adds.length)
    for (let k = 0; k < maxLen; k += 1) {
      const l = dels[k]
      const r = adds[k]
      rows.push({
        left: l,
        right: r,
        anchorLine: r?.newLine ?? l?.newLine ?? 0,
        file: r?.file ?? l?.file ?? '',
      })
    }
  }
  return rows
}

type UnifiedDisplayItem =
  | { type: 'line'; line: ParsedDiffLine; index: number }
  | { type: 'fold'; foldKey: string; hiddenCount: number }

function foldUnifiedLines(
  file: string,
  lines: ParsedDiffLine[],
  expandedSteps: Record<string, number>,
  pinnedLines: Set<number>,
): UnifiedDisplayItem[] {
  const out: UnifiedDisplayItem[] = []
  let i = 0
  while (i < lines.length) {
    const ln = lines[i]!
    if (ln.kind !== 'ctx' || pinnedLines.has(ln.newLine)) {
      out.push({ type: 'line', line: ln, index: i })
      i += 1
      continue
    }
    let j = i
    while (j < lines.length && lines[j]!.kind === 'ctx' && !pinnedLines.has(lines[j]!.newLine)) {
      j += 1
    }
    const runLen = j - i
    const foldKey = `${file}:${i}`
    const extraShown = (expandedSteps[foldKey] ?? 0) * 20
    const keepHead = 3 + extraShown
    const keepTail = 3
    if (runLen <= keepHead + keepTail + 4) {
      for (let k = i; k < j; k += 1) out.push({ type: 'line', line: lines[k]!, index: k })
    } else {
      for (let k = i; k < i + keepHead; k += 1) out.push({ type: 'line', line: lines[k]!, index: k })
      out.push({ type: 'fold', foldKey, hiddenCount: runLen - keepHead - keepTail })
      for (let k = j - keepTail; k < j; k += 1) out.push({ type: 'line', line: lines[k]!, index: k })
    }
    i = j
  }
  return out
}

function InlineCommentThread({
  ticketId,
  file,
  line,
  comments,
  busy,
  onRefresh,
  defaultOpenComposer,
  onCloseComposer,
}: {
  ticketId: string
  file: string
  line: number
  comments: TicketReviewComment[]
  busy: boolean
  onRefresh: () => void
  defaultOpenComposer?: boolean
  onCloseComposer?: () => void
}) {
  const [replyText, setReplyText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [showReply, setShowReply] = useState(Boolean(defaultOpenComposer))
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const base = `api/tickets/${encodeURIComponent(ticketId)}/review`

  const rootThreadId = comments[0]?.threadId || comments[0]?.id

  const submit = async () => {
    const text = replyText.trim()
    if (!text || submitting) return
    setSubmitting(true)
    try {
      await post(base, {
        action: 'comment',
        file,
        line,
        comment: text,
        ...(rootThreadId ? { threadId: rootThreadId, parentId: comments[comments.length - 1]?.id } : {}),
      })
      setReplyText('')
      setShowReply(false)
      onCloseComposer?.()
      toast(comments.length > 0 ? '已回复批注' : '已添加行级批注')
      onRefresh()
    } catch (e: any) {
      toast(e?.message || '保存批注失败', true)
    } finally {
      setSubmitting(false)
    }
  }

  const saveEdit = async (c: TicketReviewComment) => {
    const next = editText.trim()
    if (!next || submitting) return
    setSubmitting(true)
    try {
      await post(base, {
        action: 'edit',
        commentId: c.id,
        comment: next,
      })
      setEditingId(null)
      setEditText('')
      toast('批注已更新')
      onRefresh()
    } catch (e: any) {
      toast(e?.message || '编辑批注失败', true)
    } finally {
      setSubmitting(false)
    }
  }

  const toggleResolve = async (c: TicketReviewComment) => {
    setSubmitting(true)
    try {
      await post(base, {
        action: c.status === 'resolved' ? 'reopen' : 'resolve',
        commentId: c.id,
      })
      onRefresh()
    } catch (e: any) {
      toast(e?.message || '操作失败', true)
    } finally {
      setSubmitting(false)
    }
  }

  const removeComment = async (c: TicketReviewComment) => {
    setSubmitting(true)
    try {
      await post(base, { action: 'delete', commentId: c.id })
      onRefresh()
    } catch (e: any) {
      toast(e?.message || '删除失败', true)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      style={{
        margin: '4px 10px 8px 40px',
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--line, #cbd5e1)',
        background: 'var(--bg-elev, var(--bg, #fff))',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: 12,
        whiteSpace: 'normal',
      }}
      onClick={e => e.stopPropagation()}
    >
      {comments.map(c => (
        <div
          key={c.id}
          style={{
            padding: '5px 0',
            borderBottom: '1px solid var(--line, #e5e7eb)',
            opacity: c.status === 'resolved' ? 0.6 : 1,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span className="meta">
              <b>{c.author === 'agent' ? 'Agent' : c.author === 'pr' ? 'PR' : '你'}</b> · {ago(c.createdAt)} · @{c.commitSha.slice(0, 7)}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="ghost small"
                disabled={busy || submitting}
                onClick={() => {
                  setEditingId(c.id)
                  setEditText(c.comment)
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={busy || submitting}
                onClick={() => void toggleResolve(c)}
              >
                {c.status === 'resolved' ? '重开' : '已解决'}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={busy || submitting}
                onClick={() => void removeComment(c)}
              >
                删除
              </button>
            </div>
          </div>
          {editingId === c.id ? (
            <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea
                rows={2}
                value={editText}
                aria-label="编辑行级批注"
                onChange={e => setEditText(e.target.value)}
                onKeyDown={e => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && editText.trim()) {
                    e.preventDefault()
                    void saveEdit(c)
                  }
                }}
                style={{ width: '100%', fontSize: 12 }}
              />
              <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="ghost small"
                  disabled={submitting}
                  onClick={() => { setEditingId(null); setEditText('') }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary small"
                  disabled={busy || submitting || !editText.trim()}
                  onClick={() => void saveEdit(c)}
                >
                  保存修改
                </button>
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 4, lineHeight: 1.5, overflowWrap: 'break-word' }}>{c.comment}</div>
          )}
        </div>
      ))}

      {showReply || defaultOpenComposer ? (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            rows={2}
            autoFocus={Boolean(defaultOpenComposer)}
            value={replyText}
            aria-label={comments.length > 0 ? `回复 ${file}:${line} 的批注` : `对 ${file}:${line} 添加行级批注`}
            onChange={e => setReplyText(e.target.value)}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && replyText.trim()) {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder={comments.length > 0 ? '回复该行讨论（⌘/Ctrl+Enter 发送）…' : `对 ${file}:${line} 添加行级批注（⌘/Ctrl+Enter 保存）…`}
            style={{ width: '100%', fontSize: 12 }}
          />
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="ghost small"
              disabled={submitting}
              onClick={() => {
                setShowReply(false)
                setReplyText('')
                onCloseComposer?.()
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="primary small"
              disabled={busy || submitting || !replyText.trim()}
              onClick={() => void submit()}
            >
              {submitting ? '保存中…' : comments.length > 0 ? '回复' : '保存批注'}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ marginTop: 6 }}>
          <button type="button" className="ghost small" onClick={() => setShowReply(true)}>
            回复
          </button>
        </div>
      )}
    </div>
  )
}

export function DiffViewer({
  ticketId,
  files,
  diff,
  truncated,
  reviews,
  busy,
  onRefresh,
}: {
  ticketId: string
  files: TicketDiffFile[]
  diff: string
  truncated: boolean
  reviews: TicketReviewComment[]
  busy: boolean
  onRefresh: () => void
}) {
  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [expandedFolds, setExpandedFolds] = useState<Record<string, number>>({})
  const [extraFileDiffs, setExtraFileDiffs] = useState<Record<string, DiffFileBlock>>({})
  const [loadingFile, setLoadingFile] = useState<string | null>(null)
  const [activeComposer, setActiveComposer] = useState<{ file: string; line: number } | null>(null)
  const [filterFile, setFilterFile] = useState<string>('')

  const baseBlocks = useMemo(() => parseDiffByFile(diff), [diff])
  const blockMap = useMemo(() => {
    const m = new Map<string, DiffFileBlock>()
    for (const b of baseBlocks) m.set(b.file, b)
    for (const [k, b] of Object.entries(extraFileDiffs)) m.set(k, b)
    return m
  }, [baseBlocks, extraFileDiffs])

  const reviewsByFileLine = useMemo(() => {
    const m = new Map<string, TicketReviewComment[]>()
    for (const r of reviews) {
      const k = `${r.file}:${r.line}`
      const list = m.get(k) ?? []
      list.push(r)
      m.set(k, list)
    }
    return m
  }, [reviews])

  const loadSingleFile = async (filePath: string) => {
    setLoadingFile(filePath)
    try {
      const res = await get<TicketFileDiffResponse>(
        `api/tickets/${encodeURIComponent(ticketId)}/diff/file?path=${encodeURIComponent(filePath)}`,
      )
      if (!res.available) {
        toast(res.reason || '无法读取单文件 Diff', true)
        return
      }
      const parsed = parseDiffByFile(res.diff)
      if (parsed[0]) {
        setExtraFileDiffs(prev => ({ ...prev, [filePath]: parsed[0]! }))
      } else {
        setExtraFileDiffs(prev => ({ ...prev, [filePath]: { file: filePath, lines: [] } }))
      }
    } catch (e: any) {
      toast(e?.message || '按需加载文件 Diff 失败', true)
    } finally {
      setLoadingFile(null)
    }
  }

  const displayFiles = filterFile ? files.filter(f => f.path === filterFile) : files

  return (
    <div>
      <div
        className="card"
        style={{
          marginBottom: 10,
          padding: '8px 12px',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span className="meta">视图：</span>
          <button
            type="button"
            className={viewMode === 'unified' ? 'primary small' : 'ghost small'}
            onClick={() => setViewMode('unified')}
          >
            Unified 单列
          </button>
          <button
            type="button"
            className={viewMode === 'split' ? 'primary small' : 'ghost small'}
            onClick={() => setViewMode('split')}
          >
            Side-by-Side 分栏
          </button>
          {files.length > 1 && (
            <select
              value={filterFile}
              onChange={e => setFilterFile(e.target.value)}
              style={{ maxWidth: 260, fontSize: 12 }}
              aria-label="按文件筛选 Diff"
            >
              <option value="">全部改动文件 ({files.length})</option>
              {files.map(f => (
                <option key={f.path} value={f.path}>
                  [{f.status}] {f.path} (+{f.additions}/-{f.deletions})
                </option>
              ))}
            </select>
          )}
        </div>
        <span className="meta">
          点击任意代码行即可就地展开内联批注线程
          {truncated ? ' · 总 Diff 已截断，单文件支持按需完整展开' : ''}
        </span>
      </div>

      {displayFiles.map(f => {
        const block = blockMap.get(f.path)
        const isCollapsed = Boolean(collapsed[f.path])
        const fileReviews = reviews.filter(r => r.file === f.path)
        const openCount = fileReviews.filter(r => r.status === 'open').length
        const pinnedLines = new Set<number>(fileReviews.map(r => r.line))
        if (activeComposer?.file === f.path) pinnedLines.add(activeComposer.line)

        return (
          <div key={f.path} className="card" style={{ padding: 0, marginBottom: 10, overflow: 'hidden' }}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                padding: '7px 12px',
                borderBottom: isCollapsed ? 'none' : '1px solid var(--line, #e5e7eb)',
                background: 'var(--bg-soft, rgba(148,163,184,0.08))',
                cursor: 'pointer',
              }}
              onClick={() => setCollapsed(prev => ({ ...prev, [f.path]: !prev[f.path] }))}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                <span className="mono" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                <span className="pill mono" style={{ fontSize: 11 }}>{f.status}</span>
                <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{f.path}</code>
                <span style={{ color: '#16a34a', fontSize: 12 }}>+{f.additions}</span>
                <span style={{ color: '#dc2626', fontSize: 12 }}>-{f.deletions}</span>
                {openCount > 0 && <span className="pill" style={{ fontSize: 11 }}>待返工 {openCount}</span>}
              </div>
              <div style={{ display: 'flex', gap: 6 }} onClick={e => e.stopPropagation()}>
                {(!block || truncated) && (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={loadingFile === f.path}
                    onClick={() => void loadSingleFile(f.path)}
                  >
                    {loadingFile === f.path ? '加载中…' : '完整加载单文件'}
                  </button>
                )}
              </div>
            </div>

            {!isCollapsed && (
              <div
                role="region"
                aria-label={`${f.path} 代码改动`}
                tabIndex={0}
                style={{
                  maxHeight: 540,
                  overflow: 'auto',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: 12,
                  lineHeight: 1.55,
                }}
              >
                {!block || block.lines.length === 0 ? (
                  <div className="meta" style={{ padding: '10px 12px' }}>
                    {truncated
                      ? '该文件因全局 Diff 截断暂未载入，点击右上角「完整加载单文件」查看。'
                      : '该文件无可显示的文本行改动（可能是空文件、权限变更或二进制文件）。'}
                  </div>
                ) : viewMode === 'unified' ? (
                  foldUnifiedLines(f.path, block.lines, expandedFolds, pinnedLines).map(item => {
                    if (item.type === 'fold') {
                      return (
                        <div
                          key={item.foldKey}
                          style={{
                            padding: '3px 12px',
                            background: 'rgba(148, 163, 184, 0.1)',
                            borderTop: '1px dashed var(--line, #cbd5e1)',
                            borderBottom: '1px dashed var(--line, #cbd5e1)',
                            fontFamily: 'system-ui, -apple-system, sans-serif',
                            fontSize: 11,
                          }}
                        >
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => setExpandedFolds(prev => ({ ...prev, [item.foldKey]: (prev[item.foldKey] ?? 0) + 1 }))}
                          >
                            ↕ 展开未改动上下文（隐藏 {item.hiddenCount} 行，每次展开 20 行）
                          </button>
                        </div>
                      )
                    }
                    const ln = item.line
                    const bg = ln.kind === 'add'
                      ? 'rgba(22, 163, 74, 0.14)'
                      : ln.kind === 'del'
                        ? 'rgba(220, 38, 38, 0.14)'
                        : ln.kind === 'hunk'
                          ? 'rgba(59, 130, 246, 0.12)'
                          : 'transparent'
                    const clickable = Boolean(ln.newLine > 0 && ln.kind !== 'header' && ln.kind !== 'hunk')
                    const lineKey = `${f.path}:${ln.newLine}`
                    const lineComments = clickable ? (reviewsByFileLine.get(lineKey) ?? []) : []
                    const isComposing = Boolean(
                      clickable && activeComposer && activeComposer.file === f.path && activeComposer.line === ln.newLine,
                    )
                    const showThread = clickable && ln.kind !== 'del' && (lineComments.length > 0 || isComposing)
                    return (
                      <div key={item.index}>
                        <div
                          onClick={() => clickable && setActiveComposer({ file: f.path, line: ln.newLine })}
                          style={{
                            display: 'flex',
                            gap: 8,
                            padding: '1px 10px',
                            background: bg,
                            cursor: clickable ? 'pointer' : 'default',
                            whiteSpace: 'pre',
                          }}
                          title={clickable ? `点击在 ${f.path}:${ln.newLine} 添加内联批注` : undefined}
                        >
                          <span style={{ width: 38, textAlign: 'right', opacity: 0.45, userSelect: 'none', flexShrink: 0 }}>
                            {ln.oldLine > 0 ? ln.oldLine : ''}
                          </span>
                          <span style={{ width: 38, textAlign: 'right', opacity: 0.55, userSelect: 'none', flexShrink: 0 }}>
                            {ln.kind !== 'del' && ln.newLine > 0 ? ln.newLine : ''}
                          </span>
                          <span style={{ flex: 1 }}>{ln.text}</span>
                        </div>
                        {showThread && (
                          <InlineCommentThread
                            ticketId={ticketId}
                            file={f.path}
                            line={ln.newLine}
                            comments={lineComments}
                            busy={busy}
                            onRefresh={onRefresh}
                            defaultOpenComposer={isComposing}
                            onCloseComposer={() => setActiveComposer(null)}
                          />
                        )}
                      </div>
                    )
                  })
                ) : (
                  <div style={{ minWidth: 560 }}>
                    {buildSplitRows(block.lines).map((row, idx) => {
                      const isHunk = row.left?.kind === 'hunk' || row.right?.kind === 'hunk'
                      if (isHunk) {
                        return (
                          <div
                            key={idx}
                            style={{
                              padding: '2px 10px',
                              background: 'rgba(59, 130, 246, 0.12)',
                              whiteSpace: 'pre',
                            }}
                          >
                            {row.left?.text || row.right?.text}
                          </div>
                        )
                      }
                      const clickable = row.anchorLine > 0
                      const lineKey = `${f.path}:${row.anchorLine}`
                      const lineComments = clickable ? (reviewsByFileLine.get(lineKey) ?? []) : []
                      const isComposing = Boolean(
                        clickable && activeComposer && activeComposer.file === f.path && activeComposer.line === row.anchorLine,
                      )
                      return (
                        <div key={idx}>
                          <div
                            onClick={() => clickable && setActiveComposer({ file: f.path, line: row.anchorLine })}
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                              borderBottom: '1px solid rgba(148,163,184,0.08)',
                              cursor: clickable ? 'pointer' : 'default',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                gap: 6,
                                padding: '1px 8px',
                                background: row.left?.kind === 'del' ? 'rgba(220, 38, 38, 0.14)' : 'transparent',
                                borderRight: '1px solid var(--line, #e5e7eb)',
                                whiteSpace: 'pre',
                                overflow: 'hidden',
                              }}
                            >
                              <span style={{ width: 34, textAlign: 'right', opacity: 0.45, userSelect: 'none', flexShrink: 0 }}>
                                {row.left?.oldLine || ''}
                              </span>
                              <span style={{ flex: 1 }}>{row.left?.text ?? ''}</span>
                            </div>
                            <div
                              style={{
                                display: 'flex',
                                gap: 6,
                                padding: '1px 8px',
                                background: row.right?.kind === 'add' ? 'rgba(22, 163, 74, 0.14)' : 'transparent',
                                whiteSpace: 'pre',
                                overflow: 'hidden',
                              }}
                            >
                              <span style={{ width: 34, textAlign: 'right', opacity: 0.55, userSelect: 'none', flexShrink: 0 }}>
                                {row.right?.newLine || ''}
                              </span>
                              <span style={{ flex: 1 }}>{row.right?.text ?? ''}</span>
                            </div>
                          </div>
                          {(lineComments.length > 0 || isComposing) && (
                            <InlineCommentThread
                              ticketId={ticketId}
                              file={f.path}
                              line={row.anchorLine}
                              comments={lineComments}
                              busy={busy}
                              onRefresh={onRefresh}
                              defaultOpenComposer={isComposing}
                              onCloseComposer={() => setActiveComposer(null)}
                            />
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
