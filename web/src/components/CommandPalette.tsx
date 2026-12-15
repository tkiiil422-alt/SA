/**
 * 商业级全局超级命令面板（⌘K / Ctrl+K）：
 * - 三大极速前缀模式：
 *   1. `>` 即时操控动作（主题切换、宠物专注/巡游、智能体检、快捷键速查、新建智能体）
 *   2. `?` 直接向 Ghosyn 宠物 / GY 智能体发问（回车直连随身工作舱作答）
 *   3. `!` 极速原地派单（回车直接创建工作台工单并跳转）
 * - 最近访问路由置顶记忆 + 悬停预取页面分片（0ms 切页）
 * - 全平台实时搜索（工单 / GY 智能体历史 / 项目 / 长期记忆 / 系统事件）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { get, post } from '../api'
import { ago } from '../hooks'
import { Icon } from '../icons'
import { EXTRA_CMD_SHORTCUTS, NAV_BY_KEY, NAV_ITEMS, isNavVisible } from '../nav'
import { prefetchRoute } from '../route-loader'
import { markOverlayNavigationPending } from '../platform'
import { Sheet, THEME_OPTIONS, toast, type ThemeMode } from '../ui'

const RECENT_ROUTES_KEY = 'ghosyn.recent.routes.v1'

interface GlobalSearchResult {
  query: string
  tickets: Array<{ id: string; title: string; status: string; stageLabel?: string }>
  director: Array<{ id: number; sessionId: string; sessionTitle: string; snippet: string; createdAt: string }>
  projects: Array<{ id: string; name: string; status: string; files: number }>
  events: Array<{ id: number; kind: string; text: string; at: string }>
  memories: Array<{ id: string; title?: string; content?: string; scope?: string }>
}

interface PaletteEntry {
  id: string
  group: string
  icon: string
  label: string
  hint: string
  prefetchKey?: string
  action: () => void
}

function readRecentRoutes(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_ROUTES_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 5) : []
  } catch {
    return []
  }
}

export function rememberVisitedRoute(routeKey: string): void {
  if (!routeKey || !NAV_BY_KEY[routeKey]) return
  try {
    const prev = readRecentRoutes().filter(k => k !== routeKey)
    localStorage.setItem(RECENT_ROUTES_KEY, JSON.stringify([routeKey, ...prev].slice(0, 5)))
  } catch { /* ignore */ }
}

export function CommandPalette({
  open,
  onClose,
  themeMode,
  setTheme,
  disabledPlugins,
  onNewChat,
  onOpenShortcuts,
}: {
  open: boolean
  onClose: () => void
  themeMode: ThemeMode
  setTheme: (m: ThemeMode) => void
  disabledPlugins: ReadonlySet<string>
  onNewChat: () => void
  onOpenShortcuts?: () => void
}) {
  const [q, setQ] = useState('')
  const [remote, setRemote] = useState<GlobalSearchResult | null>(null)
  const [searching, setSearching] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [recentKeys, setRecentKeys] = useState<string[]>([])
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setQ('')
      setRemote(null)
      setSearching(false)
      setActiveIdx(0)
    } else {
      setRecentKeys(readRecentRoutes())
    }
  }, [open])

  const trimmed = q.trim()
  const prefixMode: 'all' | 'action' | 'ask' | 'dispatch' = trimmed.startsWith('>')
    ? 'action'
    : trimmed.startsWith('?') || trimmed.startsWith('？')
      ? 'ask'
      : trimmed.startsWith('!') || trimmed.startsWith('！')
        ? 'dispatch'
        : 'all'
  const queryBody = prefixMode === 'all' ? trimmed : trimmed.slice(1).trim()

  useEffect(() => {
    if (!open || prefixMode !== 'all') { setRemote(null); setSearching(false); return }
    if (queryBody.length < 2) { setRemote(null); setSearching(false); return }
    const ctl = new AbortController()
    setSearching(true)
    const timer = setTimeout(() => {
      get<GlobalSearchResult>(`api/search?q=${encodeURIComponent(queryBody)}&limit=6`, ctl.signal)
        .then(r => { if (!ctl.signal.aborted) setRemote(r) })
        .catch(() => { /* 忽略取消或瞬时网络波动 */ })
        .finally(() => { if (!ctl.signal.aborted) setSearching(false) })
    }, 180)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [open, prefixMode, queryBody])

  const pick = (href: string) => {
    markOverlayNavigationPending()
    onClose()
    location.hash = href
  }
  const openDirectorSession = (sessionId: string) => {
    try { sessionStorage.setItem('sa-director-open-session', sessionId) } catch { /* ignore */ }
    markOverlayNavigationPending()
    onClose()
    location.hash = '#/director'
    setTimeout(() => window.dispatchEvent(new CustomEvent('sa-director-select-session', { detail: { sessionId } })), 60)
  }

  const dispatchNow = async (promptText: string) => {
    const clean = promptText.trim()
    if (!clean) return
    onClose()
    try {
      const res = await post<{ ticket?: { id?: string }; id?: string }>('api/tickets', {
        title: clean.slice(0, 42),
        prompt: clean,
      })
      const tid = res?.ticket?.id || res?.id
      toast('工单已极速创建')
      if (tid) location.hash = `#/workbench/${encodeURIComponent(tid)}`
      else location.hash = '#/workbench'
    } catch (e: unknown) {
      toast(`派单失败：${e instanceof Error ? e.message : String(e)}`, true)
    }
  }

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = []
    const needle = queryBody.toLowerCase()

    // 模式 1：`?` 直接快问 Ghosyn / GY 智能体
    if (prefixMode === 'ask') {
      out.push({
        id: 'ask-pet-now',
        group: '向 Ghosyn 随身副驾发问',
        icon: 'director',
        label: queryBody ? `问 GY：${queryBody}` : '输入问题后按 Enter 直连随身工作舱',
        hint: '自动携带当前页面与聚焦工单上下文，实时流式作答',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-open', {
            detail: { tab: 'copilot', prompt: queryBody || '', autoSend: Boolean(queryBody) },
          }))
        },
      })
      out.push({
        id: 'ask-pet-brief',
        group: '向 Ghosyn 随身副驾发问',
        icon: 'system',
        label: '零 Token 实时系统体检（/诊断）',
        hint: '无需模型费用，毫秒汇总健康分、工位与异常根因',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-open', {
            detail: { tab: 'copilot', prompt: '/诊断', autoSend: true },
          }))
        },
      })
      return out
    }

    // 模式 2：`!` 极速原地派单
    if (prefixMode === 'dispatch') {
      out.push({
        id: 'dispatch-now',
        group: '极速创建工单',
        icon: 'workbench',
        label: queryBody ? `立即派发工单：${queryBody}` : '输入任务内容后按 Enter 秒建工单',
        hint: '直接创建任务并跳转至多引擎工作台实时监控',
        action: () => {
          if (queryBody) void dispatchNow(queryBody)
          else pick('#/new')
        },
      })
      return out
    }

    const actionPool: PaletteEntry[] = [
      {
        id: 'act-new-chat',
        group: '快捷操作',
        icon: 'new',
        label: '新建智能体（网页 / 微信 / 飞书 / QQ）',
        hint: '创建网页对话或打开即时通信会话 · Alt+N',
        action: () => { onClose(); onNewChat() },
      },
      {
        id: 'act-dispatch',
        group: '快捷操作',
        icon: 'workbench',
        label: '进入多引擎直播工作台',
        hint: '监控 Claude Code / Codex / AGY / Pi 并行任务与 Diff · Alt+2',
        prefetchKey: 'workbench',
        action: () => pick('#/workbench'),
      },
      {
        id: 'act-pet-copilot',
        group: '快捷操作',
        icon: 'director',
        label: '展开 Ghosyn 随身工作舱（Ctrl+Shift+G）',
        hint: '原地审批、改向或带着当前页上下文直连 GY 智能体',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-open', { detail: { tab: 'copilot' } }))
        },
      },
      {
        id: 'act-pet-insights',
        group: '快捷操作',
        icon: 'system',
        label: '打开 Ghosyn 智能体检与一键自愈',
        hint: '查看系统健康分、模型熔断诊断、人设与协同记忆',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-open', { detail: { tab: 'insights' } }))
        },
      },
      {
        id: 'act-pet-focus',
        group: '快捷操作',
        icon: 'bell',
        label: '切换 Ghosyn 宠物专注免打扰模式',
        hint: '专注期间静默闲聊气泡，仅保留紧急告警与待审批角标 · Alt+F',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-toggle-focus'))
        },
      },
      ...(onOpenShortcuts ? [{
        id: 'act-shortcuts',
        group: '快捷操作',
        icon: 'grid',
        label: '查看全部快捷键与高能手势（Shift+?）',
        hint: '掌握 Alt+1..5、前缀命令、右键指挥环与划词快问',
        action: () => { onClose(); onOpenShortcuts() },
      }] : []),
    ]

    if (prefixMode === 'action') {
      for (const act of actionPool) {
        if (!needle || act.label.toLowerCase().includes(needle) || act.hint.toLowerCase().includes(needle)) {
          out.push(act)
        }
      }
      for (const t of THEME_OPTIONS) {
        if (!needle || t.label.toLowerCase().includes(needle) || t.id.includes(needle)) {
          out.push({
            id: `act-theme-${t.id}`,
            group: '切换界面外观',
            icon: t.dark ? 'moon' : 'sun',
            label: `切换主题：${t.label}`,
            hint: t.desc,
            action: () => { setTheme(t.id); onClose() },
          })
        }
      }
      return out
    }

    if (!needle) {
      // 最近访问置顶（最快回切）
      for (const rk of recentKeys) {
        const nav = NAV_BY_KEY[rk]
        if (nav && isNavVisible(nav, disabledPlugins)) {
          out.push({
            id: `rec-${nav.key}`,
            group: '最近访问',
            icon: nav.icon,
            label: nav.label,
            hint: nav.desc,
            prefetchKey: nav.key,
            action: () => pick(`#/${nav.key}`),
          })
        }
      }
      out.push(...actionPool)
    }

    if (remote) {
      for (const t of remote.tickets) {
        out.push({
          id: `tk-${t.id}`,
          group: `工单匹配 (${remote.tickets.length})`,
          icon: 'tickets',
          label: t.title,
          hint: `#${t.id.slice(-6)} · ${t.stageLabel || t.status}`,
          prefetchKey: 'tickets',
          action: () => pick(`#/tickets/${encodeURIComponent(t.id)}`),
        })
      }
      for (const d of remote.director) {
        out.push({
          id: `dir-${d.id}`,
          group: `GY 智能体对话历史 (${remote.director.length})`,
          icon: 'director',
          label: d.sessionTitle || d.sessionId,
          hint: d.snippet,
          prefetchKey: 'director',
          action: () => openDirectorSession(d.sessionId),
        })
      }
      for (const p of remote.projects) {
        out.push({
          id: `prj-${p.id}`,
          group: `项目库 (${remote.projects.length})`,
          icon: 'projects',
          label: p.name,
          hint: `${p.id} · ${p.files} 个文件`,
          prefetchKey: 'projects',
          action: () => pick('#/projects'),
        })
      }
      if (!disabledPlugins.has('memory-skills')) {
        for (const m of remote.memories) {
          out.push({
            id: `mem-${m.id}`,
            group: `长期记忆 (${remote.memories.length})`,
            icon: 'memory',
            label: m.title || '记忆条目',
            hint: String(m.content || '').slice(0, 90),
            prefetchKey: 'memory',
            action: () => pick('#/memory'),
          })
        }
      }
      for (const ev of remote.events) {
        out.push({
          id: `ev-${ev.id}`,
          group: `系统事件 (${remote.events.length})`,
          icon: 'events',
          label: ev.text,
          hint: `${ev.kind} · ${ago(ev.at)}`,
          prefetchKey: 'events',
          action: () => pick('#/events'),
        })
      }
    }

    const navMatches = NAV_ITEMS.filter(item =>
      isNavVisible(item, disabledPlugins)
      && (!needle || item.label.toLowerCase().includes(needle) || item.desc.toLowerCase().includes(needle) || item.keywords.toLowerCase().includes(needle)),
    )
    for (const item of navMatches) {
      out.push({
        id: `nav-${item.key}`,
        group: '功能导航',
        icon: item.icon,
        label: item.label,
        hint: item.desc,
        prefetchKey: item.key,
        action: () => pick(`#/${item.key}`),
      })
    }

    const extraMatches = EXTRA_CMD_SHORTCUTS.filter(item =>
      !needle || item.label.toLowerCase().includes(needle) || item.hint.toLowerCase().includes(needle) || item.keywords.toLowerCase().includes(needle),
    )
    for (const item of extraMatches) {
      out.push({
        id: `set-${item.href}`,
        group: '系统设置直达',
        icon: 'settings',
        label: item.label,
        hint: item.hint,
        prefetchKey: 'settings',
        action: () => pick(item.href),
      })
    }

    return out
  }, [prefixMode, queryBody, remote, disabledPlugins, recentKeys]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setActiveIdx(0) }, [entries.length, q])
  useEffect(() => {
    if (!open) return
    const activeEl = listRef.current?.querySelector('.cmd-row.is-active') as HTMLElement | null
    activeEl?.scrollIntoView?.({ block: 'nearest' })
    const activeEntry = entries[activeIdx]
    if (activeEntry?.prefetchKey) prefetchRoute(activeEntry.prefetchKey)
  }, [activeIdx, open, entries])

  if (!open) return null

  const grouped: Array<{ group: string; items: Array<PaletteEntry & { idx: number }> }> = []
  entries.forEach((entry, idx) => {
    const last = grouped[grouped.length - 1]
    if (last && last.group === entry.group) last.items.push({ ...entry, idx })
    else grouped.push({ group: entry.group, items: [{ ...entry, idx }] })
  })

  const setPrefix = (prefix: string) => {
    setQ(prefix)
    inputRef.current?.focus()
  }

  return (
    <Sheet title="全局超级命令面板" onClose={onClose} wide>
      <div className="cmd-inputwrap">
        <Icon name="search" size={16} />
        <input
          ref={inputRef}
          className="cmd-input"
          value={q}
          autoFocus
          placeholder="搜索工单/历史/页面，或输入 > 动作、? 问宠物、! 极速派单…"
          onChange={e => setQ(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setActiveIdx(i => (entries.length ? (i + 1) % entries.length : 0))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setActiveIdx(i => (entries.length ? (i - 1 + entries.length) % entries.length : 0))
            } else if (e.key === 'Enter' && entries[activeIdx]) {
              e.preventDefault()
              entries[activeIdx]!.action()
            }
          }}
        />
        {q && <button type="button" className="ghost small" onClick={() => setQ('')}>清空</button>}
      </div>

      <div className="cmd-prefixes" role="group" aria-label="极速前缀模式">
        <button
          type="button"
          className={prefixMode === 'action' ? 'cmd-prefixchip is-on' : 'cmd-prefixchip'}
          onClick={() => setPrefix('> ')}
        >
          <span className="mono">&gt;</span> 快捷动作
        </button>
        <button
          type="button"
          className={prefixMode === 'ask' ? 'cmd-prefixchip is-on' : 'cmd-prefixchip'}
          onClick={() => setPrefix('? ')}
        >
          <span className="mono">?</span> 问 Ghosyn
        </button>
        <button
          type="button"
          className={prefixMode === 'dispatch' ? 'cmd-prefixchip is-on' : 'cmd-prefixchip'}
          onClick={() => setPrefix('! ')}
        >
          <span className="mono">!</span> 极速派单
        </button>
      </div>

      <div className="cmd-themes" role="group" aria-label="界面主题">
        {THEME_OPTIONS.map(t => (
          <button
            key={t.id}
            type="button"
            className={themeMode === t.id ? 'cmd-theme is-on' : 'cmd-theme'}
            onClick={() => setTheme(t.id)}
          >
            <i className="theme-dot" style={{ background: t.swatch }} />
            <span>{t.label}</span>
          </button>
        ))}
      </div>

      <div ref={listRef} className="cmdlist">
        {searching && <div className="meta" style={{ padding: '6px 10px' }}>正在全平台检索…</div>}
        {grouped.map(g => (
          <div key={g.group} className="cmd-sec">
            <div className="cmd-group">{g.group}</div>
            {g.items.map(item => (
              <button
                key={item.id}
                type="button"
                className={item.idx === activeIdx ? 'cmd-row is-active' : 'cmd-row'}
                onMouseEnter={() => {
                  setActiveIdx(item.idx)
                  if (item.prefetchKey) prefetchRoute(item.prefetchKey)
                }}
                onClick={item.action}
              >
                <Icon name={item.icon} size={16} />
                <span className="cmd-row__main">
                  <b>{item.label}</b>
                  <span className="meta">{item.hint}</span>
                </span>
                <Icon name="chev" size={14} />
              </button>
            ))}
          </div>
        ))}
        {!searching && entries.length === 0 && (
          <p className="empty">没有找到与「{q}」匹配的结果。</p>
        )}
      </div>
    </Sheet>
  )
}
