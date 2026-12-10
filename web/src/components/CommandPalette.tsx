/**
 * 商业级全局命令面板（⌘K / Ctrl+K）：
 * - 全平台实时搜索（工单 / SA助手历史 / 项目 / 长期记忆 / 系统事件）
 * - 支持键盘上下方向键、Enter 直达、Esc 关闭
 * - 一键切换界面主题与快速新开对话/派单
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { get } from '../api'
import { ago } from '../hooks'
import { Icon } from '../icons'
import { EXTRA_CMD_SHORTCUTS, NAV_ITEMS, isNavVisible } from '../nav'
import { Sheet, THEME_OPTIONS, type ThemeMode } from '../ui'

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
  action: () => void
}

export function CommandPalette({
  open,
  onClose,
  themeMode,
  setTheme,
  disabledPlugins,
  onNewChat,
}: {
  open: boolean
  onClose: () => void
  themeMode: ThemeMode
  setTheme: (m: ThemeMode) => void
  disabledPlugins: ReadonlySet<string>
  onNewChat: () => void
}) {
  const [q, setQ] = useState('')
  const [remote, setRemote] = useState<GlobalSearchResult | null>(null)
  const [searching, setSearching] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) { setQ(''); setRemote(null); setSearching(false); setActiveIdx(0) }
  }, [open])

  useEffect(() => {
    if (!open) return
    const trimmed = q.trim()
    if (trimmed.length < 2) { setRemote(null); setSearching(false); return }
    const ctl = new AbortController()
    setSearching(true)
    const timer = setTimeout(() => {
      get<GlobalSearchResult>(`api/search?q=${encodeURIComponent(trimmed)}&limit=6`, ctl.signal)
        .then(r => { if (!ctl.signal.aborted) setRemote(r) })
        .catch(() => { /* 忽略取消或瞬时网络波动 */ })
        .finally(() => { if (!ctl.signal.aborted) setSearching(false) })
    }, 200)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [open, q])

  const pick = (href: string) => { onClose(); location.hash = href }
  const openDirectorSession = (sessionId: string) => {
    try { sessionStorage.setItem('sa-director-open-session', sessionId) } catch { /* ignore */ }
    onClose()
    location.hash = '#/director'
    setTimeout(() => window.dispatchEvent(new CustomEvent('sa-director-select-session', { detail: { sessionId } })), 60)
  }

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = []
    const needle = q.trim().toLowerCase()

    if (!needle) {
      out.push({
        id: 'act-new-chat',
        group: '快捷操作',
        icon: 'new',
        label: '新开SA助手对话（网页 / 飞书 / QQ）',
        hint: '创建独立网页对话或绑定即时通信通道',
        action: () => { onClose(); onNewChat() },
      })
      out.push({
        id: 'act-dispatch',
        group: '快捷操作',
        icon: 'workbench',
        label: '进入多引擎直播工作台',
        hint: '监控 Claude Code / Codex / Pi 并行任务与 Diff',
        action: () => pick('#/workbench'),
      })
      out.push({
        id: 'act-pet-copilot',
        group: '快捷操作',
        icon: 'director',
        label: '展开 Ghosyn 随身工作舱（Ctrl+Shift+G）',
        hint: '原地审批、改向或带着当前页上下文直连 SA 助手',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-open', { detail: { tab: 'copilot' } }))
        },
      })
      out.push({
        id: 'act-pet-focus',
        group: '快捷操作',
        icon: 'bell',
        label: '切换 Ghosyn 宠物专注免打扰模式',
        hint: '专注期间静默闲聊气泡，仅保留紧急告警与待审批角标',
        action: () => {
          onClose()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-toggle-focus'))
        },
      })
    }

    if (remote) {
      for (const t of remote.tickets) {
        out.push({
          id: `tk-${t.id}`,
          group: `工单匹配 (${remote.tickets.length})`,
          icon: 'tickets',
          label: t.title,
          hint: `#${t.id.slice(-6)} · ${t.stageLabel || t.status}`,
          action: () => pick(`#/tickets/${encodeURIComponent(t.id)}`),
        })
      }
      for (const d of remote.director) {
        out.push({
          id: `dir-${d.id}`,
          group: `SA助手对话历史 (${remote.director.length})`,
          icon: 'director',
          label: d.sessionTitle || d.sessionId,
          hint: d.snippet,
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
        action: () => pick(item.href),
      })
    }

    return out
  }, [q, remote, disabledPlugins]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setActiveIdx(0) }, [entries.length, q])
  useEffect(() => {
    if (!open) return
    const activeEl = listRef.current?.querySelector('.cmd-row.is-active') as HTMLElement | null
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIdx, open])

  if (!open) return null

  const grouped: Array<{ group: string; items: Array<PaletteEntry & { idx: number }> }> = []
  entries.forEach((entry, idx) => {
    const last = grouped[grouped.length - 1]
    if (last && last.group === entry.group) last.items.push({ ...entry, idx })
    else grouped.push({ group: entry.group, items: [{ ...entry, idx }] })
  })

  return (
    <Sheet title="全局搜索与命令面板" onClose={onClose} wide>
      <div className="cmd-inputwrap">
        <Icon name="search" size={16} />
        <input
          className="cmd-input"
          value={q}
          autoFocus
          placeholder="搜索工单、对话历史、项目、记忆，或输入页面名（↑↓ 选择，Enter 直达）…"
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
                onMouseEnter={() => setActiveIdx(item.idx)}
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
