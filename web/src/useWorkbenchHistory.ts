import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchFleetItem, WorkbenchHistoryResponse } from '../../src/shared/api-types.ts'
import { API, get, HttpError } from './api'

const EMPTY: WorkbenchFleetItem[] = []
const pageStart = (key: string) => ({
  key, items: EMPTY, offset: 0, cursor: null as string | null, hasMore: true, loading: Boolean(key), failed: false,
})

/** 只保存当前服务的工单编号。标题、目录、执行记录始终来自已获授权的响应。 */
function favoriteKey() {
  const endpoint = new URL(API('api/workbench/history'), document.baseURI)
  return 'sa_wb_favorites_v1:' + endpoint.origin + endpoint.pathname
}

function readFavorites() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(favoriteKey()) || '[]')
    if (Array.isArray(ids)) return new Set<string>(ids.filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)))
  } catch { /* 存储不可用时仅在当前页面保留收藏。 */ }
  return new Set<string>()
}

function mergeItems(...lists: WorkbenchFleetItem[][]) {
  const byId = new Map<string, WorkbenchFleetItem>()
  for (const list of lists) for (const item of list) if (!byId.has(item.ticketId)) byId.set(item.ticketId, item)
  return [...byId.values()]
}

/** 仅在进入收藏时，按批补齐实时列表和已加载历史中没有的会话。 */
function useFavoriteItems(active: boolean, ids: Set<string>, loaded: WorkbenchFleetItem[]) {
  const missing = useMemo(() => {
    if (!active) return ''
    const known = new Set(loaded.map(item => item.ticketId))
    return [...ids].filter(id => !known.has(id)).join(',')
  }, [active, ids, loaded])
  const [batch, setBatch] = useState({ key: '', items: EMPTY, failed: false })
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!missing) {
      setBatch({ key: '', items: EMPTY, failed: false })
      return
    }
    const ctl = new AbortController()
    const fetchMissing = async () => {
      const requested = missing.split(',')
      const items: WorkbenchFleetItem[] = []
      try {
        for (let i = 0; i < requested.length; i += 30) {
          const chunk = requested.slice(i, i + 30)
          const params = new URLSearchParams({ limit: '30', ids: chunk.join(',') })
          const result = await get<WorkbenchHistoryResponse>('api/workbench/history?' + params, ctl.signal)
          if (ctl.signal.aborted) return
          // 老版本可能忽略 ids，不能将非收藏项带进列表。
          if (!Array.isArray(result.items) || result.hasMore || result.items.some(row => !chunk.includes(row.ticketId))) {
            throw new Error('服务器不支持按会话编号查询')
          }
          items.push(...result.items)
        }
        setBatch({ key: missing, items, failed: false })
      } catch {
        if (!ctl.signal.aborted) setBatch({ key: missing, items, failed: true })
      }
    }
    void fetchMissing()
    return () => ctl.abort()
  }, [missing, attempt])
  return {
    items: active ? batch.items : EMPTY,
    loading: !!missing && batch.key !== missing,
    failed: !!missing && batch.key === missing && batch.failed,
    retry: () => { setBatch(prev => ({ ...prev, key: '' })); retry(n => n + 1) },
  }
}

/** 实时列表优先；历史分页补齐更早会话。搜索与普通分页均不依赖实时列表的截断条数。 */
export function useWorkbenchHistory(live: WorkbenchFleetItem[] = EMPTY, query: string, runner: string) {
  const q = query.trim().toLowerCase()
  const params = new URLSearchParams()
  if (q) params.set('q', q)
  if (runner !== 'all') params.set('runner', runner)
  const key = params.toString()
  const [favorites, setFavorites] = useState(readFavorites)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  useEffect(() => {
    try { localStorage.setItem(favoriteKey(), JSON.stringify([...favorites])) } catch { /* 仅本次保留 */ }
  }, [favorites])
  const toggleFavorite = (ticketId: string) => {
    setFavorites(prev => {
      const next = new Set(prev)
      if (next.has(ticketId)) next.delete(ticketId)
      else next.add(ticketId)
      return next
    })
  }
  // 进入搜索不清空已翻到的普通历史，断网时也可筛选已加载的会话和本地别名。
  const [archive, setArchive] = useState(() => pageStart(''))
  const [results, setResults] = useState(() => pageStart(''))
  const [opened, setOpened] = useState<WorkbenchFleetItem>()
  const page = key || favoritesOnly ? results : archive
  const setPage = key ? setResults : setArchive
  // 查询切换的第一帧也不展示旧响应。收藏视图的关键词与引擎筛选均在本地完成。
  const current = favoritesOnly || page.key === key ? page : pageStart(key)
  const request = useRef<AbortController>()
  const liveIds = useRef(new Set<string>())
  useEffect(() => { liveIds.current = new Set(live.map(item => item.ticketId)) }, [live])

  const load = useCallback(async (start: number, after: string | null = null) => {
    request.current?.abort()
    const ctl = new AbortController()
    request.current = ctl
    setPage(prev => ({ ...prev, loading: true, failed: false }))
    let cursor = after
    let offset = start
    try {
      let result: WorkbenchHistoryResponse
      const seen = new Set<string>()
      // 前几页可能完全被实时列表覆盖，继续直到找到新记录或到达末尾。
      do {
        const params = new URLSearchParams(key)
        params.set('limit', '30')
        if (cursor) {
          seen.add(cursor)
          params.set('cursor', cursor)
        } else params.set('offset', String(offset))
        result = await get<WorkbenchHistoryResponse>('api/workbench/history?' + params, ctl.signal)
        if (ctl.signal.aborted) return
        if (!Array.isArray(result.items) || !Number.isSafeInteger(result.offset) || result.offset < 0
          || (!cursor && result.offset !== offset) || (result.nextCursor && seen.has(result.nextCursor))) {
          throw new Error('无效的历史分页')
        }
        // 游标定位的实际排名可能因插入、删除而变化；无游标的旧后端继续使用偏移。
        offset = result.offset + result.items.length
        cursor = result.nextCursor ?? null
      } while (result.hasMore && (cursor || offset < result.total) && result.items.length && result.items.every(item => liveIds.current.has(item.ticketId)))
      setPage(prev => ({
        key, items: mergeItems(prev.items, result.items), offset, cursor,
        hasMore: result.hasMore && result.items.length > 0, failed: false, loading: false,
      }))
    } catch (error) {
      // 服务重启或切换版本后若游标失效，重试从第一页开始；已显示的历史仍然保留。
      const reset = cursor && error instanceof HttpError && error.status === 400
      if (!ctl.signal.aborted) setPage(prev => ({
        ...prev, ...(reset ? { offset: 0, cursor: null } : {}), failed: true, loading: false,
      }))
    }
  }, [key, setPage])

  useEffect(() => {
    setArchive(prev => prev.loading ? { ...prev, loading: false } : prev)
    if (favoritesOnly) return
    setResults(pageStart(key))
    const timer = key ? window.setTimeout(() => void load(0), 240) : undefined
    return () => { window.clearTimeout(timer); request.current?.abort() }
  }, [key, load, favoritesOnly])

  const loaded = useMemo(() => mergeItems(live, current.items, archive.items, opened ? [opened] : EMPTY),
    [live, current.items, archive.items, opened])
  const saved = useFavoriteItems(favoritesOnly, favorites, loaded)
  const items = useMemo(() => saved.items.length ? mergeItems(loaded, saved.items) : loaded, [loaded, saved.items])

  const remove = (ticketId: string) => {
    request.current?.abort()
    setFavorites(prev => {
      if (!prev.has(ticketId)) return prev
      const next = new Set(prev)
      next.delete(ticketId)
      return next
    })
    const withoutDeleted = (prev: typeof archive) => ({
      ...prev, loading: false, items: prev.items.filter(item => item.ticketId !== ticketId),
      // 删除会使 offset 分页前移；保守回看一行，重复项在合并时去重。
      offset: Math.max(0, prev.offset - 1),
    })
    setArchive(withoutDeleted)
    setResults(withoutDeleted)
    setOpened(prev => prev?.ticketId === ticketId ? undefined : prev)
  }
  return {
    items, favorites, favoritesOnly, setFavoritesOnly, toggleFavorite, remove,
    filterKey: favoritesOnly ? 'favorites&' + key : key,
    loading: favoritesOnly ? saved.loading : current.loading,
    failed: favoritesOnly ? saved.failed : current.failed,
    hasMore: !favoritesOnly && current.hasMore,
    loadMore: favoritesOnly ? saved.retry : () => void load(current.offset, current.cursor),
    // 搜索选中历史会话后，即便清空搜索，也保留该条目的执行器和项目上下文。
    rememberSelection: (item: WorkbenchFleetItem) => setOpened(liveIds.current.has(item.ticketId) ? undefined : item),
  }
}
