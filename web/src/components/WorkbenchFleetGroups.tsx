import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type { WorkbenchFleetItem } from '../../../src/shared/api-types.ts'
import { Icon } from '../icons'
import type { RecordTarget } from './ProjectRecordsSheet'
import './workbench-fleet-groups.css'

type Mode = 'project' | 'status'
type Preferences = { mode: Mode; collapsed: string[] }
type Group = { key: string; name: string; items: WorkbenchFleetItem[] }

const STORAGE_KEY = 'sa_wb_groups_v1'
const UNASSIGNED = '未分配项目'
const STATUSES = ['等你拍板', '实时运行中', '最近结束'] as const
const statusIndex = (item: WorkbenchFleetItem) => item.status === 'ended' ? 2 : item.needsPerson ? 0 : 1

function readPreferences(): Preferences {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
    if (raw && Array.isArray(raw.collapsed)) {
      return {
        mode: raw.mode === 'status' ? 'status' : 'project',
        collapsed: raw.collapsed.filter((k: unknown) => typeof k === 'string'),
      }
    }
  } catch { /* 本地存储被禁用或旧数据不可读时，仍可在本次会话中折叠。 */ }
  return { mode: 'project', collapsed: [] }
}

export function matchesFleetQuery(item: WorkbenchFleetItem, title: string, query: string): boolean {
  return !query || [title, item.title, item.ticketId, item.cwd, item.runnerId, item.projectId, item.projectName, !item.projectId && UNASSIGNED, !item.projectId && '未关联项目']
    .some(s => s && s.toLowerCase().includes(query))
}

function groupFleet(items: WorkbenchFleetItem[], mode: Mode): Group[] {
  if (mode === 'status') {
    return STATUSES.map((name, i) => ({
      key: 'status:' + i, name, items: items.filter(item => statusIndex(item) === i),
    })).filter(g => g.items.length)
  }
  const byProject = new Map<string, Group>()
  for (const item of items) {
    const id = item.projectId || ''
    let group = byProject.get(id)
    if (!group) {
      group = { key: 'project:' + id, name: id ? item.projectName || id : UNASSIGNED, items: [] }
      byProject.set(id, group)
    }
    group.items.push(item)
  }
  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const { name } of byProject.values()) {
    if (names.has(name)) duplicates.add(name)
    names.add(name)
  }
  for (const [id, group] of byProject) {
    if (id && duplicates.has(group.name)) group.name += ' · ' + id
    // 同状态保留接口顺序，组内优先展示待决事项，其次运行和历史会话。
    group.items.sort((a, b) => statusIndex(a) - statusIndex(b))
  }
  return [...byProject.values()]
}

export function FavoriteStar({ filled }: { filled: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
      stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" fill={filled ? 'currentColor' : 'none'}>
      <path d="m12 2.5 3 6.2 6.8 1-4.9 4.8 1.2 6.8L12 18l-6.1 3.3 1.2-6.8-4.9-4.8 6.8-1z" />
    </svg>
  )
}

/** 左侧列表与移动端会话抽屉共用。筛选只临时展开命中的项目，不改用户的折叠偏好。 */
export function WorkbenchFleetGroups({ items, activeId, filterKey, favoritesOnly, onFavoritesChange, onRecords, renderItem }: {
  items: WorkbenchFleetItem[]
  activeId: string
  filterKey: string
  favoritesOnly: boolean
  onFavoritesChange: (only: boolean) => void
  onRecords: (target: RecordTarget) => void
  renderItem: (item: WorkbenchFleetItem) => ReactNode
}) {
  const id = useId()
  const [prefs, setPrefs] = useState(readPreferences)
  const [filteredCollapsed, setFilteredCollapsed] = useState<string[]>([])
  useEffect(() => { setFilteredCollapsed([]) }, [filterKey])
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)) } catch { /* 仅当前会话保存 */ }
  }, [prefs])

  const groups = useMemo(() => groupFleet(items, prefs.mode), [items, prefs.mode])
  const collapsed = filterKey ? filteredCollapsed : prefs.collapsed
  const allCollapsed = groups.every(g => collapsed.includes(g.key))
  const toggle = (keys: string[], fold: boolean) => {
    const next = fold ? [...new Set([...collapsed, ...keys])] : collapsed.filter(k => !keys.includes(k))
    if (filterKey) setFilteredCollapsed(next)
    else setPrefs({ ...prefs, collapsed: next })
  }

  return (
    <>
      <div className="wb-fleetgroup__bar">
        <div role="group" aria-label="会话分组方式" className="wb-fleetgroup__modes">
          {(['project', 'status'] as const).map(mode => (
            <button type="button" key={mode} aria-pressed={prefs.mode === mode}
              onClick={() => setPrefs({ ...prefs, mode })}>
              {mode === 'project' ? '按项目' : '按状态'}
            </button>
          ))}
        </div>
        <div className="wb-fleetgroup__tools">
          <button type="button" className="wb-fleetgroup__saved" aria-label="只看收藏" title="只看本机收藏"
            aria-pressed={favoritesOnly} onClick={() => onFavoritesChange(!favoritesOnly)}>
            <FavoriteStar filled={favoritesOnly} />
            收藏
          </button>
          {groups.length > 0 && (
            <button type="button" className="wb-fleetgroup__all" onClick={() => toggle(groups.map(g => g.key), !allCollapsed)}>
              {allCollapsed ? '全部展开' : '全部收起'}
            </button>
          )}
        </div>
      </div>
      {groups.map(group => {
        const expanded = !collapsed.includes(group.key)
        const current = group.items.some(item => item.ticketId === activeId)
        const waiting = group.items.filter(item => statusIndex(item) === 0).length
        const listId = id + '-' + group.key
        const projectId = prefs.mode === 'project' ? group.items[0]?.projectId : undefined
        return (
          <div key={group.key} className="wb-fleetgroup" data-current={current}>
            <div className="wb-fleetgroup__head">
              <button type="button" className="wb-fleetgroup__toggle" title={group.name}
                aria-expanded={expanded} aria-controls={listId}
                onClick={() => toggle([group.key], expanded)}>
                <Icon name="chev" size={14} />
                {prefs.mode === 'project' && <Icon name="projects" size={16} />}
                <span className="wb-fleetgroup__name">{group.name}</span>
                {prefs.mode === 'project' && waiting > 0 && (
                  <span className="wb-fleetgroup__waiting">{waiting} 待办</span>
                )}
                <span className="wb-fleetgroup__count">{group.items.length}</span>
              </button>
              {projectId && <button type="button" className="wb-fleetgroup__records" aria-haspopup="dialog"
                aria-label={`查看项目记录：${group.name}`}
                onClick={e => onRecords({ projectId, name: group.name, trigger: e.currentTarget })}>
                <Icon name="clock" size={14} />记录
              </button>}
            </div>
            <div id={listId} className="wb-fleetgroup__items" hidden={!expanded}>
              {expanded && group.items.map(renderItem)}
            </div>
          </div>
        )
      })}
    </>
  )
}
