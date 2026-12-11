/**
 * Orca 风格工单文件浏览器与受控轻量编辑器（R1 工作台检查器「文件」板块）。
 *
 * 支持：
 * - 顶部作用域切换胶囊（项目目录 / 工作区 / 产出，消费后端去重后的 availableScopes）；
 * - 面包屑导航、文件名快速筛选、隐藏文件切换与手动/变更提示刷新；
 * - 单层目录懒加载折叠树（噪音目录 `.git` / `node_modules` / `dist` 默认折叠降噪，支持显式展开）；
 * - 等宽带行号源码查看、Markdown 源码/渲染切换、光栅图片安全预览、SVG 纯文本防 XSS、二进制/超大文件下载；
 * - 受控编辑保存（`expectedMtime` 乐观锁冲突检测）、复制相对路径、一键插入 `@<relPath>` 引用至工作台输入框；
 * - 支持从 Diff 面板点击文件联动定位并展开祖先目录打开目标文件。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API, HttpError, get, put } from '../api'
import { Icon } from '../icons'
import { pushOverlayBackState } from '../platform'
import { Empty, Markdown, bytes, copyText, toast, useMediaQuery } from '../ui'
import type {
  TicketFileContentResponse,
  TicketFileSaveResponse,
  TicketFileScope,
  TicketFileTreeEntry,
  TicketFileTreeResponse,
} from '../../../src/shared/api-types.ts'

export interface FileJumpTarget {
  path: string
  scope?: TicketFileScope
  nonce: number
}

export interface FileInspectorProps {
  ticketId: string
  /** 外部联动跳转目标（如从 Diff 面板点击文件名触发）。 */
  jumpTarget?: FileJumpTarget | null
  /** 一键将 `@<relPath>` 引用插入工作台输入框。 */
  onInsertReference?: (refText: string) => void
  /** 当前工单步进活动计数（用于提示或自动刷新）。 */
  activityHint?: number
}

const SCOPE_LABELS: Record<TicketFileScope, string> = {
  project: '项目目录',
  workspace: '工作区',
  output: '产出',
}

function isWriteProtectedPath(relPath: string): boolean {
  const segs = relPath.split('/').filter(Boolean)
  return segs.some(seg => {
    const lower = seg.toLowerCase()
    return (
      lower === '.git'
      || lower === 'node_modules'
      || lower === '.ssh'
      || lower === '.gnupg'
      || lower === '.aws'
      || lower === '.kube'
      || lower.startsWith('.env')
      || /^vault\./i.test(seg)
    )
  })
}

function isMarkdownFile(filePath: string, language?: string): boolean {
  if (language === 'markdown') return true
  return /\.(md|markdown|mdx)$/i.test(filePath)
}

function fileBadgeIcon(entry: TicketFileTreeEntry): string {
  if (entry.kind === 'dir') return entry.ignored ? '🗂️' : '📁'
  const ext = entry.ext || ''
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'].includes(ext)) return '🖼️'
  if (['md', 'mdx', 'markdown', 'txt'].includes(ext)) return '📝'
  if (['json', 'yaml', 'yml', 'toml'].includes(ext)) return '⚙️'
  return '📄'
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx >= 0 ? relPath.slice(0, idx) : ''
}

function ancestorDirsOf(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean)
  const dirs: string[] = []
  for (let i = 0; i < parts.length - 1; i += 1) {
    dirs.push(parts.slice(0, i + 1).join('/'))
  }
  return dirs
}

export function FileInspector({
  ticketId,
  jumpTarget,
  onInsertReference,
  activityHint,
}: FileInspectorProps) {
  const [scope, setScope] = useState<TicketFileScope>('project')
  const [availableScopes, setAvailableScopes] = useState<TicketFileScope[]>(['project', 'output'])
  const [rootLabel, setRootLabel] = useState<string>('项目目录')
  const [currentDir, setCurrentDir] = useState<string>('')
  const [showHidden, setShowHidden] = useState<boolean>(false)
  const [searchQuery, setSearchQuery] = useState<string>('')

  const [treeCache, setTreeCache] = useState<Record<string, TicketFileTreeResponse>>({})
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(false)
  const [treeError, setTreeError] = useState<string>('')

  const [selectedFile, setSelectedFile] = useState<string>('')
  const [fileContent, setFileContent] = useState<TicketFileContentResponse | null>(null)
  const [fileLoading, setFileLoading] = useState<boolean>(false)
  const [fileError, setFileError] = useState<string>('')
  const [markdownPreview, setMarkdownPreview] = useState<boolean>(false)

  const [editing, setEditing] = useState<boolean>(false)
  const [draftContent, setDraftContent] = useState<string>('')
  const [saving, setSaving] = useState<boolean>(false)
  const [saveConflict, setSaveConflict] = useState<string>('')
  const [dirtyHint, setDirtyHint] = useState<boolean>(false)

  const isMobile = useMediaQuery('(max-width: 959px)')
  const mobileViewerOpen = isMobile && Boolean(selectedFile || fileLoading || fileError)

  const closeMobileFileViewer = useCallback(() => {
    setSelectedFile('')
    setFileContent(null)
    setFileError('')
    setEditing(false)
    setSaveConflict('')
  }, [])

  // 移动端打开文件源码时压入返回栈，按 Android 返回键平滑退回目录树
  useEffect(() => {
    if (!mobileViewerOpen) return
    return pushOverlayBackState('file-inspector-viewer', closeMobileFileViewer)
  }, [mobileViewerOpen, closeMobileFileViewer])

  const reqTokenRef = useRef(0)
  const currentDirRef = useRef(currentDir)
  currentDirRef.current = currentDir
  const lastJumpNonceRef = useRef<number>(0)
  const pendingJumpRef = useRef<FileJumpTarget | null>(null)
  const lastActivityRef = useRef<number | undefined>(activityHint)

  // 加载单个目录层级（单层懒加载）
  const fetchTreeDir = useCallback(async (
    targetScope: TicketFileScope,
    dirPath: string,
    hidden: boolean,
    tokenSnapshot?: number,
  ): Promise<TicketFileTreeResponse | null> => {
    setLoadingDirs(prev => ({ ...prev, [dirPath]: true }))
    try {
      const url = `api/tickets/${encodeURIComponent(ticketId)}/files/tree?scope=${encodeURIComponent(targetScope)}&path=${encodeURIComponent(dirPath)}&showHidden=${hidden ? '1' : '0'}`
      const res = await get<TicketFileTreeResponse>(url)
      if (tokenSnapshot !== undefined && tokenSnapshot !== reqTokenRef.current) return null
      setAvailableScopes(res.availableScopes?.length ? res.availableScopes : [targetScope])
      setRootLabel(res.rootLabel || SCOPE_LABELS[targetScope])
      setTreeCache(prev => ({ ...prev, [dirPath]: res }))
      if (dirPath === currentDirRef.current) setTreeError('')
      return res
    } catch (err: any) {
      if (tokenSnapshot !== undefined && tokenSnapshot !== reqTokenRef.current) return null
      const msg = String(err?.message || err || '读取目录失败')
      if (dirPath === '' || dirPath === currentDirRef.current) setTreeError(msg)
      else toast(msg, true)
      return null
    } finally {
      setLoadingDirs(prev => {
        const next = { ...prev }
        delete next[dirPath]
        return next
      })
    }
  }, [ticketId])

  // 加载单个文件内容
  const loadFileContent = useCallback(async (
    targetScope: TicketFileScope,
    relPath: string,
    tokenSnapshot?: number,
  ) => {
    if (!relPath) return
    setSelectedFile(relPath)
    setFileLoading(true)
    setFileError('')
    setSaveConflict('')
    setEditing(false)
    setMarkdownPreview(false)
    try {
      const url = `api/tickets/${encodeURIComponent(ticketId)}/files/content?scope=${encodeURIComponent(targetScope)}&path=${encodeURIComponent(relPath)}`
      const res = await get<TicketFileContentResponse>(url)
      if (tokenSnapshot !== undefined && tokenSnapshot !== reqTokenRef.current) return
      setFileContent(res)
      setDraftContent(res.content ?? '')
      setDirtyHint(false)
    } catch (err: any) {
      if (tokenSnapshot !== undefined && tokenSnapshot !== reqTokenRef.current) return
      setFileContent(null)
      setFileError(String(err?.message || err || '读取文件失败'))
    } finally {
      if (tokenSnapshot === undefined || tokenSnapshot === reqTokenRef.current) {
        setFileLoading(false)
      }
    }
  }, [ticketId])

  // 切换工单、作用域或隐藏文件开关时重置树缓存并加载根目录（严禁因 currentDir 变化触发重置）
  useEffect(() => {
    reqTokenRef.current += 1
    const tok = reqTokenRef.current
    currentDirRef.current = ''
    setTreeCache({})
    setExpandedDirs({})
    setTreeError('')
    setCurrentDir('')
    setSelectedFile('')
    setFileContent(null)
    setFileError('')
    setEditing(false)
    setSaveConflict('')
    setDirtyHint(false)
    void fetchTreeDir(scope, '', showHidden, tok)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketId, scope, showHidden])

  // 监听工单步进活动变化：提示用户文件可能有更新（不打断正在编辑的草稿）
  useEffect(() => {
    if (lastActivityRef.current === undefined) {
      lastActivityRef.current = activityHint
      return
    }
    if (activityHint !== undefined && activityHint !== lastActivityRef.current) {
      lastActivityRef.current = activityHint
      setDirtyHint(true)
    }
  }, [activityHint])

  // 响应来自 Diff 面板等外部位置的文件定位跳转
  useEffect(() => {
    const candidate = pendingJumpRef.current ?? (jumpTarget && jumpTarget.nonce !== lastJumpNonceRef.current ? jumpTarget : null)
    if (!candidate || !candidate.path) return

    const targetScope = candidate.scope ?? scope
    if (targetScope !== scope) {
      pendingJumpRef.current = candidate
      setScope(targetScope)
      return
    }

    pendingJumpRef.current = null
    lastJumpNonceRef.current = candidate.nonce
    const cleanPath = candidate.path.replace(/^\/+/, '')
    const tok = reqTokenRef.current
    const ancestors = ancestorDirsOf(cleanPath)
    setCurrentDir('')
    setTreeCollapsed(false)
    setExpandedDirs(prev => {
      const next = { ...prev }
      for (const d of ancestors) next[d] = true
      return next
    })
    void Promise.all([
      fetchTreeDir(targetScope, '', showHidden, tok),
      ...ancestors.map(d => fetchTreeDir(targetScope, d, showHidden, tok)),
      loadFileContent(targetScope, cleanPath, tok),
    ])
  }, [jumpTarget, scope, showHidden, fetchTreeDir, loadFileContent])

  // 手动刷新目录树与当前打开文件
  const handleRefresh = useCallback(async () => {
    const tok = reqTokenRef.current
    const dirsToReload = Array.from(new Set([
      currentDir,
      ...Object.entries(expandedDirs).filter(([, open]) => open).map(([dir]) => dir),
    ]))
    setDirtyHint(false)
    setTreeCache({})
    await Promise.all(dirsToReload.map(d => fetchTreeDir(scope, d, showHidden, tok)))
    if (selectedFile && !editing) {
      await loadFileContent(scope, selectedFile, tok)
    }
  }, [currentDir, expandedDirs, fetchTreeDir, scope, showHidden, selectedFile, editing, loadFileContent])

  const handleScopeChange = (nextScope: TicketFileScope) => {
    if (nextScope === scope) return
    setScope(nextScope)
  }

  const handleToggleDir = (entry: TicketFileTreeEntry) => {
    const isOpen = Boolean(expandedDirs[entry.path])
    const nextOpen = !isOpen
    setExpandedDirs(prev => ({ ...prev, [entry.path]: nextOpen }))
    if (nextOpen && !treeCache[entry.path]) {
      void fetchTreeDir(scope, entry.path, showHidden, reqTokenRef.current)
    }
  }

  const navigateBreadcrumb = (dirPath: string) => {
    currentDirRef.current = dirPath
    setCurrentDir(dirPath)
    if (!treeCache[dirPath]) {
      void fetchTreeDir(scope, dirPath, showHidden, reqTokenRef.current)
    }
  }

  const handleSave = async () => {
    if (!fileContent || saving) return
    setSaving(true)
    setSaveConflict('')
    try {
      const res = await put<TicketFileSaveResponse>(
        `api/tickets/${encodeURIComponent(ticketId)}/files/content`,
        {
          scope,
          path: fileContent.path,
          content: draftContent,
          ...(fileContent.mtime ? { expectedMtime: fileContent.mtime } : {}),
        },
      )
      setFileContent(prev => prev ? {
        ...prev,
        content: draftContent,
        size: res.size,
        mtime: res.mtime,
      } : prev)
      setEditing(false)
      toast('文件已保存')
      const parent = parentDirOf(fileContent.path)
      void fetchTreeDir(scope, parent, showHidden, reqTokenRef.current)
    } catch (err: any) {
      if (err instanceof HttpError && err.status === 409) {
        setSaveConflict(err.message || '文件在后台已被修改，请先刷新最新内容后再保存。')
      } else {
        toast(err?.message || '保存失败', true)
      }
    } finally {
      setSaving(false)
    }
  }

  // 面包屑节点：优先展示选中文件的完整目录层级，或当前聚焦目录层级
  const breadcrumbSegments = useMemo(() => {
    const base = selectedFile && (!currentDir || selectedFile.startsWith(`${currentDir}/`))
      ? parentDirOf(selectedFile)
      : currentDir
    if (!base) return [] as Array<{ label: string; path: string }>
    const parts = base.split('/').filter(Boolean)
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join('/'),
    }))
  }, [currentDir, selectedFile])

  const normalizedFilter = searchQuery.trim().toLowerCase()

  const matchesSubtree = useCallback((entry: TicketFileTreeEntry): boolean => {
    if (!normalizedFilter) return true
    if (entry.name.toLowerCase().includes(normalizedFilter) || entry.path.toLowerCase().includes(normalizedFilter)) {
      return true
    }
    if (entry.kind === 'dir') {
      const childResp = treeCache[entry.path]
      if (childResp) {
        return childResp.items.some(child => matchesSubtree(child))
      }
    }
    return false
  }, [normalizedFilter, treeCache])

  const renderTreeEntries = (dirPath: string, depth: number) => {
    const resp = treeCache[dirPath]
    const isLoading = Boolean(loadingDirs[dirPath])
    if (!resp && isLoading) {
      return <div className="wb-ftree__loading" style={{ paddingLeft: 12 + depth * 14 }}>正在加载目录…</div>
    }
    if (!resp) return null
    const visibleItems = resp.items.filter(matchesSubtree)
    if (visibleItems.length === 0) {
      return (
        <div className="wb-ftree__loading" style={{ paddingLeft: 12 + depth * 14 }}>
          {normalizedFilter ? '没有匹配该名称的文件' : '空目录'}
        </div>
      )
    }

    return (
      <Fragment>
        {visibleItems.map(entry => {
          const isDir = entry.kind === 'dir'
          const isExpanded = isDir && (Boolean(expandedDirs[entry.path]) || Boolean(normalizedFilter && treeCache[entry.path]))
          const isSelected = !isDir && selectedFile === entry.path
          return (
            <Fragment key={entry.path}>
              <button
                type="button"
                role="treeitem"
                aria-expanded={isDir ? isExpanded : undefined}
                aria-selected={isSelected}
                className={`wb-ftree__row${isSelected ? ' is-selected' : ''}${entry.ignored ? ' is-ignored' : ''}`}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                title={entry.path}
                onClick={() => {
                  if (isDir) handleToggleDir(entry)
                  else void loadFileContent(scope, entry.path, reqTokenRef.current)
                }}
              >
                <span className="wb-ftree__chev">{isDir ? (isExpanded ? '▾' : '▸') : ''}</span>
                <span className="wb-ftree__icon" aria-hidden="true">{fileBadgeIcon(entry)}</span>
                <span className="wb-ftree__name">{entry.name}</span>
                {entry.ignored && <span className="wb-ftree__tag">降噪</span>}
                {!isDir && <span className="wb-ftree__size">{bytes(entry.size)}</span>}
              </button>
              {isDir && isExpanded && renderTreeEntries(entry.path, depth + 1)}
            </Fragment>
          )
        })}
        {resp.truncated && (
          <div className="wb-ftree__loading" style={{ paddingLeft: 12 + depth * 14 }}>
            该目录超过 500 项，仅显示前 500 项
          </div>
        )}
      </Fragment>
    )
  }

  const codeLines = useMemo(() => {
    if (!fileContent || fileContent.kind !== 'text') return []
    return (fileContent.content ?? '').split(/\r?\n/)
  }, [fileContent])

  const canEditCurrent = Boolean(
    fileContent
    && fileContent.kind === 'text'
    && !fileContent.truncated
    && !isWriteProtectedPath(fileContent.path),
  )

  const canPreviewMarkdown = Boolean(
    fileContent
    && fileContent.kind === 'text'
    && isMarkdownFile(fileContent.path, fileContent.language),
  )

  const effectiveDownloadUrl = fileContent?.downloadUrl
    || (selectedFile ? `api/tickets/${encodeURIComponent(ticketId)}/files/content?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(selectedFile)}&download=1` : '')

  return (
    <div className="wb-files" aria-label="工单文件检查器">
      <div className="wb-files__top">
        <div className="wb-files__scopes">
          <div className="wb-files__scopepills" role="tablist" aria-label="文件根目录作用域">
            {availableScopes.map(sc => (
              <button
                key={sc}
                type="button"
                role="tab"
                className="wb-files__scopebtn"
                aria-pressed={scope === sc}
                onClick={() => handleScopeChange(sc)}
              >
                {SCOPE_LABELS[sc]}
              </button>
            ))}
          </div>
          <span className="wb-files__rootlabel" title={rootLabel}>{rootLabel}</span>
        </div>

        <div className="wb-files__toolbar">
          <label className="wb-files__search">
            <Icon name="search" size={13} />
            <input
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="筛选文件名…"
              aria-label="筛选文件名"
            />
          </label>
          <button
            type="button"
            className="wb-files__toolbtn"
            aria-pressed={showHidden}
            title="显示或隐藏以 . 开头的配置文件"
            onClick={() => setShowHidden(v => !v)}
          >
            {showHidden ? '已显隐藏' : '隐藏文件'}
          </button>
          <button
            type="button"
            className="wb-files__toolbtn"
            title="刷新目录树与当前文件"
            onClick={() => void handleRefresh()}
          >
            刷新
          </button>
        </div>

        <nav className="wb-files__crumbs" aria-label="文件路径面包屑">
          <button
            type="button"
            className={`wb-files__crumb${breadcrumbSegments.length === 0 && !selectedFile ? ' is-current' : ''}`}
            onClick={() => navigateBreadcrumb('')}
          >
            根目录
          </button>
          {breadcrumbSegments.map((seg, idx) => (
            <Fragment key={seg.path}>
              <span className="wb-files__crumbsep">/</span>
              <button
                type="button"
                className={`wb-files__crumb${idx === breadcrumbSegments.length - 1 && !selectedFile ? ' is-current' : ''}`}
                onClick={() => navigateBreadcrumb(seg.path)}
              >
                {seg.label}
              </button>
            </Fragment>
          ))}
          {selectedFile && (
            <>
              <span className="wb-files__crumbsep">/</span>
              <span className="wb-files__crumb is-current">
                {selectedFile.split('/').pop()}
              </span>
            </>
          )}
        </nav>

        {dirtyHint && (
          <div className="wb-files__banner" role="status">
            <span>执行器刚刚更新了步骤，文件列表可能已变化。</span>
            <button type="button" className="wb-files__toolbtn" onClick={() => void handleRefresh()}>
              立即刷新
            </button>
          </div>
        )}

        {treeError && (
          <div className="wb-files__banner is-err" role="alert">
            <span>{treeError}</span>
          </div>
        )}
      </div>

      <div className={`wb-files__split${mobileViewerOpen ? ' is-mobile-viewer' : ''}`}>
        <div className={`wb-files__treepane${!selectedFile && !fileLoading && !fileError ? ' is-full' : ''}${treeCollapsed ? ' is-collapsed' : ''}`}>
          <div className="wb-files__panehead">
            <span>{currentDir ? `目录：/${currentDir}` : '项目目录树'}</span>
            {(selectedFile || fileLoading || fileError) && !isMobile && (
              <button
                type="button"
                className="wb-files__crumb"
                onClick={() => setTreeCollapsed(v => !v)}
              >
                {treeCollapsed ? '展开目录树 ▾' : '收起目录树 ▴'}
              </button>
            )}
          </div>
          {!treeCollapsed && (
            <div className="wb-files__treescroll" role="tree" aria-label="目录文件树">
              {renderTreeEntries(currentDir, 0)}
            </div>
          )}
        </div>

        {(selectedFile || fileLoading || fileError) && (
          <section className="wb-fileview" aria-label="文件内容视图">
            <div className="wb-fileview__head">
              <div className="wb-fileview__title">
                {isMobile && (
                  <button
                    type="button"
                    className="wb-fileview__back"
                    onClick={closeMobileFileViewer}
                  >
                    ← 返回目录
                  </button>
                )}
                <span className="wb-fileview__path" title={selectedFile}>{selectedFile}</span>
                {fileContent && (
                  <span className="wb-fileview__meta">
                    {fileContent.language || fileContent.mime} · {bytes(fileContent.size)}
                  </span>
                )}
              </div>
              <div className="wb-fileview__acts">
                {selectedFile && onInsertReference && (
                  <button
                    type="button"
                    className="wb-fileview__btn"
                    title={`将 @${selectedFile} 插入对话输入框`}
                    onClick={() => onInsertReference(`@${selectedFile} `)}
                  >
                    引用 @路径
                  </button>
                )}
                {selectedFile && (
                  <button
                    type="button"
                    className="wb-fileview__btn"
                    onClick={() => copyText(selectedFile, '已复制相对路径')}
                  >
                    复制路径
                  </button>
                )}
                {canPreviewMarkdown && !editing && (
                  <button
                    type="button"
                    className="wb-fileview__btn"
                    aria-pressed={markdownPreview}
                    onClick={() => setMarkdownPreview(v => !v)}
                  >
                    {markdownPreview ? '源码' : '渲染预览'}
                  </button>
                )}
                {canEditCurrent && !editing && (
                  <button
                    type="button"
                    className="wb-fileview__btn"
                    onClick={() => {
                      setDraftContent(fileContent?.content ?? '')
                      setSaveConflict('')
                      setEditing(true)
                    }}
                  >
                    编辑
                  </button>
                )}
                {editing && (
                  <>
                    <button
                      type="button"
                      className="wb-fileview__btn is-primary"
                      disabled={saving}
                      onClick={() => void handleSave()}
                    >
                      {saving ? '保存中…' : '保存'}
                    </button>
                    <button
                      type="button"
                      className="wb-fileview__btn"
                      disabled={saving}
                      onClick={() => {
                        setEditing(false)
                        setSaveConflict('')
                        setDraftContent(fileContent?.content ?? '')
                      }}
                    >
                      取消
                    </button>
                  </>
                )}
                {effectiveDownloadUrl && (
                  <a className="wb-fileview__btn" href={API(effectiveDownloadUrl)}>
                    下载
                  </a>
                )}
              </div>
            </div>

            {saveConflict && (
              <div className="wb-files__banner is-err" role="alert">
                <span>{saveConflict}</span>
                <button
                  type="button"
                  className="wb-files__toolbtn"
                  onClick={() => void loadFileContent(scope, selectedFile, reqTokenRef.current)}
                >
                  刷新最新内容
                </button>
              </div>
            )}

            {fileContent?.truncated && (
              <div className="wb-files__banner" role="status">
                <span>文件超过 200 KB，仅预览前 200 KiB 文本内容。</span>
                {effectiveDownloadUrl && (
                  <a className="wb-files__toolbtn" href={API(effectiveDownloadUrl)}>下载完整文件</a>
                )}
              </div>
            )}

            <div className="wb-fileview__body">
              {fileLoading ? (
                <p className="meta" style={{ padding: 12 }}>正在加载文件内容…</p>
              ) : fileError ? (
                <p className="warn" style={{ padding: 12 }}>{fileError}</p>
              ) : !fileContent ? (
                <Empty>请选择文件查看内容。</Empty>
              ) : fileContent.kind === 'image' ? (
                <div className="wb-fileview__imgwrap">
                  <img
                    className="wb-fileview__img"
                    src={API(fileContent.rawUrl || '')}
                    alt={fileContent.path}
                  />
                  <span className="meta">{fileContent.mime} · {bytes(fileContent.size)}</span>
                </div>
              ) : fileContent.kind === 'binary' ? (
                <div className="wb-fileview__binary">
                  <b>二进制文件暂不支持在线文本预览</b>
                  <span className="meta">{fileContent.path}（{fileContent.mime} · {bytes(fileContent.size)}）</span>
                  {effectiveDownloadUrl && (
                    <a className="btn small primary" href={API(effectiveDownloadUrl)}>下载文件</a>
                  )}
                </div>
              ) : editing ? (
                <textarea
                  className="wb-fileview__editor"
                  aria-label="编辑文件内容"
                  value={draftContent}
                  onChange={e => setDraftContent(e.target.value)}
                />
              ) : markdownPreview && canPreviewMarkdown ? (
                <div className="wb-fileview__md">
                  <Markdown text={fileContent.content ?? ''} />
                </div>
              ) : (
                <div className="wb-fileview__code" role="region" aria-label="文件源码">
                  {codeLines.map((line, idx) => (
                    <div key={idx} className="wb-fileview__line">
                      <span className="wb-fileview__ln">{idx + 1}</span>
                      <span className="wb-fileview__txt">{line || ' '}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
