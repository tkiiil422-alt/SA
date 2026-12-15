/**
 * 商业级应用外壳（AppShell 旗舰流畅版）：
 * - PC 端（>=960px）：可折叠应用侧边栏（224px 完整标签 / 64px 精简轨道）+ 48px 上下文域导航顶栏 + 迷你健康召唤胶囊 + 全高工作视口
 * - 移动端（<960px）：48px 精简磨砂顶栏 + 子域横滑胶囊条 + 原生 5 格底部导航栏（打字弹软键盘时自动收起）+ 全功能应用抽屉
 * - 悬停/聚焦智能路由预取（0ms 瞬开切页）、全局快捷键体系（⌘K / Alt+1..5 / Alt+N / Alt+F / Shift+?）
 * - 集成全局划词快捷工具条（SelectionQuickBar）、快捷键速查表（ShortcutSheet）与 5-Tab 随身智能宠物（GhosynPet）
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { put } from '../api'
import { usePoll } from '../hooks'
import { GhosynMark, Icon } from '../icons'
import { markOverlayNavigationPending, pushOverlayBackState } from '../platform'
import {
  NAV_BY_KEY,
  NAV_GROUPS_ORDER,
  NAV_ITEMS,
  SIDEBAR_PRIMARY_KEYS,
  SIDEBAR_SECTIONS,
  getDomainTabs,
  getNavPageHeading,
  getPageLabel,
  isNavVisible,
  type NavItem,
} from '../nav'
import { prefetchRoute } from '../route-loader'
import {
  DialogHost,
  Sheet,
  Skeleton,
  THEME_OPTIONS,
  ToastHost,
  hasOpenSheet,
  toast,
  useMediaQuery,
  useTheme,
  type ThemeMode,
} from '../ui'
import { useViewportLock } from '../hooks/useViewportLock'
import { LiveContext, useLiveSource } from '../useLive'
import { playGentleChime } from '../sound'
import type { PluginDescriptor } from '../../../src/shared/api-types.ts'
import { CommandPalette, rememberVisitedRoute } from './CommandPalette'
import { GhosynPet, evaluateSystemHealth } from './GhosynPet'
import { SelectionQuickBar } from './SelectionQuickBar'
import { ShortcutSheet } from './ShortcutSheet'
import '../styles/ghosyn.css'

const SIDEBAR_COLLAPSE_KEY = 'sa-sidebar-collapsed-v1'
const EMPTY_PLUGIN_SET: ReadonlySet<string> = new Set()
const ALT_ROUTE_KEYS: readonly string[] = ['director', 'workbench', 'tickets', 'hub', 'settings']

interface PluginStateValue {
  disabled: ReadonlySet<string>
  ready: boolean
}
const DEFAULT_PLUGIN_STATE: PluginStateValue = { disabled: EMPTY_PLUGIN_SET, ready: false }
const PluginStateContext = createContext<PluginStateValue>(DEFAULT_PLUGIN_STATE)

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el.isContentEditable === true
}

/** 读取当前插件启用态与是否已完成首次拉取（避免受插件控制的子页在首帧误发 404 轮询）。 */
export function usePluginState(): PluginStateValue {
  return useContext(PluginStateContext)
}

/** 读取当前停用的子系统插件集合（复用 AppShell 单次轮询，避免各子页重复拉取）。 */
export function useDisabledPlugins(): ReadonlySet<string> {
  return useContext(PluginStateContext).disabled
}

/** 当用户通过书签或直链访问已停用插件的页面时展示友好引导与一键启用入口。 */
function PluginDisabledNotice({
  item,
  pluginId,
  plugin,
  onEnabled,
}: {
  item: NavItem
  pluginId: string
  plugin?: PluginDescriptor
  onEnabled: () => Promise<void> | void
}) {
  const [enabling, setEnabling] = useState(false)
  const heading = getNavPageHeading(item)
  const pluginTitle = plugin?.name || item.label
  const pluginDesc = plugin?.description || item.desc

  const enableNow = async () => {
    if (enabling) return
    setEnabling(true)
    try {
      await put(`api/plugins/${encodeURIComponent(pluginId)}`, { enabled: true })
      await onEnabled()
      toast(`已启用「${pluginTitle}」`)
    } catch (e: any) {
      toast(e?.message || '启用插件失败', true)
    } finally {
      setEnabling(false)
    }
  }

  return (
    <div className="page">
      <header className="phead">
        <div>
          <h1>{heading}</h1>
          <p className="phead__sub">{item.desc}</p>
        </div>
      </header>
      <section className="card plugin-guard" role="status" aria-live="polite">
        <div className="plugin-guard__head">
          <span className="plugin-guard__ic" aria-hidden="true">
            <Icon name={item.icon} size={22} />
          </span>
          <div className="plugin-guard__title">
            <div className="plugin-guard__row">
              <h2>插件「{pluginTitle}」当前已停用</h2>
              <span className="pill" data-tone="stop">已停用</span>
            </div>
            <p className="meta mono">插件标识：{pluginId}</p>
          </div>
        </div>
        <p className="plugin-guard__desc">
          {pluginDesc}。启用该插件后，本页面及对应导航入口将立即热生效，无需重启服务。
        </p>
        <div className="actions plugin-guard__acts">
          <button type="button" className="primary" disabled={enabling} onClick={enableNow}>
            {enabling ? '正在启用…' : `一键启用「${pluginTitle}」`}
          </button>
          <a className="btn" href="#/hub?tab=plugins">
            前往能力与插件中心
          </a>
        </div>
      </section>
    </div>
  )
}

export interface AppShellProps {
  hash: string
  routeKey: string
  isTicketDetail: boolean
  onLogout: () => void
  children: ReactNode
}

export function AppShell({ hash, routeKey, isTicketDetail, onLogout, children }: AppShellProps) {
  const live = useLiveSource(true)
  const theme = useTheme()
  const isMobile = useMediaQuery('(max-width: 959px)')
  const kbOpen = useViewportLock(isMobile)
  const mainRef = useRef<HTMLElement>(null)
  const msubtabsRef = useRef<HTMLElement>(null)

  const pluginsPoll = usePoll<{ items: PluginDescriptor[] }>('api/plugins', 30000)
  useEffect(() => {
    const onChanged = () => pluginsPoll.reload()
    window.addEventListener('sa-plugins-changed', onChanged)
    return () => window.removeEventListener('sa-plugins-changed', onChanged)
  }, [pluginsPoll.reload])

  const { disabledPlugins, pluginById } = useMemo(() => {
    const disabled = new Set<string>()
    const byId = new Map<string, PluginDescriptor>()
    for (const p of pluginsPoll.d?.items ?? []) {
      byId.set(p.id, p)
      if (!p.enabled) disabled.add(p.id)
    }
    return { disabledPlugins: disabled, pluginById: byId }
  }, [pluginsPoll.d])

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1' } catch { return false }
  })
  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem(SIDEBAR_COLLAPSE_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const [cmdOpen, setCmdOpen] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [themePopOpen, setThemePopOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [petSheetOpen, setPetSheetOpen] = useState(false)

  // 监听移动端随身工作舱 Bottom Sheet 开合，联动底层景深微缩
  useEffect(() => {
    const onPetSheet = (ev: Event) => {
      const open = Boolean((ev as CustomEvent<{ open?: boolean }>).detail?.open)
      setPetSheetOpen(open)
    }
    window.addEventListener('ghosyn-pet-sheet-change', onPetSheet)
    return () => window.removeEventListener('ghosyn-pet-sheet-change', onPetSheet)
  }, [])

  // 移动端弹层/抽屉接入轻量 history.pushState 返回栈，支持 Android 返回键逐层关闭
  useEffect(() => {
    if (!isMobile || !drawerOpen) return
    return pushOverlayBackState('app-drawer', () => setDrawerOpen(false))
  }, [isMobile, drawerOpen])

  useEffect(() => {
    if (!isMobile || !cmdOpen) return
    return pushOverlayBackState('app-cmd', () => setCmdOpen(false))
  }, [isMobile, cmdOpen])

  useEffect(() => {
    if (!isMobile || !toolsOpen) return
    return pushOverlayBackState('app-tools', () => setToolsOpen(false))
  }, [isMobile, toolsOpen])

  useEffect(() => {
    if (!isMobile || !shortcutsOpen) return
    return pushOverlayBackState('app-shortcuts', () => setShortcutsOpen(false))
  }, [isMobile, shortcutsOpen])

  // 记录最近访问路由供 ⌘K 置顶
  useEffect(() => {
    if (!isTicketDetail && routeKey) rememberVisitedRoute(routeKey)
  }, [routeKey, isTicketDetail])

  const b = live.board
  const need = b?.tickets.needsPerson ?? 0
  const running = b?.tickets.running ?? 0
  const health = useMemo(() => evaluateSystemHealth(b), [b])
  const isDirector = !isTicketDetail && routeKey === 'director'
  const isWorkbench = !isTicketDetail && routeKey === 'workbench'
  const routeNav = !isTicketDetail ? NAV_BY_KEY[routeKey] : undefined
  const guardPluginId = routeNav?.pluginGuard
  const isCheckingPlugin = Boolean(guardPluginId) && pluginsPoll.d === undefined && !pluginsPoll.err
  const isRouteDisabled = Boolean(guardPluginId) && disabledPlugins.has(guardPluginId!)
  const pageLabel = getPageLabel(routeKey, isTicketDetail)
  const domainTabs = useMemo(
    () => getDomainTabs(routeKey, isTicketDetail, disabledPlugins),
    [routeKey, isTicketDetail, disabledPlugins],
  )
  const liveWord = live.live ? '实时' : b ? '轮询' : live.err ? '断开' : '连接中'

  const triggerNewChat = () => {
    if (!isDirector) {
      markOverlayNavigationPending()
    }
    setDrawerOpen(false)
    setToolsOpen(false)
    if (isDirector) {
      window.dispatchEvent(new CustomEvent('sa-director-new-chat'))
    } else {
      try { sessionStorage.setItem('sa-director-new-chat', '1') } catch { /* ignore */ }
      location.hash = '#/director'
      setTimeout(() => window.dispatchEvent(new CustomEvent('sa-director-new-chat')), 80)
    }
  }

  // 全站快捷键体系：⌘K / Alt+1..5 / Alt+N / Alt+F / Shift+? / Esc
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen(v => !v)
        return
      }
      if (e.key === 'Escape') {
        if (hasOpenSheet()) return
        setThemePopOpen(false)
        setDrawerOpen(false)
        return
      }
      if (isEditableTarget(e.target) || hasOpenSheet()) return

      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const lower = e.key.toLowerCase()
        if (lower >= '1' && lower <= '5') {
          const targetKey = ALT_ROUTE_KEYS[Number(lower) - 1]
          if (targetKey) {
            e.preventDefault()
            prefetchRoute(targetKey)
            location.hash = `#/${targetKey}`
          }
        } else if (lower === 'n') {
          e.preventDefault()
          triggerNewChat()
        } else if (lower === 'f') {
          e.preventDefault()
          window.dispatchEvent(new CustomEvent('ghosyn-pet-toggle-focus'))
        }
      } else if (e.shiftKey && (e.key === '?' || e.key === '？') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        setShortcutsOpen(v => !v)
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [isDirector]) // eslint-disable-line react-hooks/exhaustive-deps

  // 路由切换或子域胶囊变化时收起弹出层、复位滚动条，并将移动端当前胶囊滚入视野
  useEffect(() => {
    setDrawerOpen(false)
    setToolsOpen(false)
    setThemePopOpen(false)
    window.scrollTo?.(0, 0)
    if (mainRef.current) mainRef.current.scrollTop = 0
    const activeTab = msubtabsRef.current?.querySelector('.is-active') as HTMLElement | null
    activeTab?.scrollIntoView?.({ inline: 'center', block: 'nearest' })
  }, [hash, routeKey, isMobile, domainTabs.length])

  const [notifyOn, setNotifyOn] = useState<boolean>(() => {
    try { return localStorage.getItem('sa-desktop-notify') === '1' } catch { return false }
  })
  const prevNeedRef = useRef(0)

  useEffect(() => {
    const base = `${pageLabel} — Ghosyn`
    document.title = need > 0 ? `(${need} 待处理) ${base}` : base
  }, [need, pageLabel])

  useEffect(() => {
    const prev = prevNeedRef.current
    prevNeedRef.current = need
    if (!notifyOn || need <= prev) return
    playGentleChime('attention', `need:${need}`)
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      try {
        const n = new Notification('Ghosyn 需要你处理', {
          body: `当前有 ${need} 条任务正在等待人工回复或审批。`,
          tag: 'sa-needs-person',
        })
        n.onclick = () => { window.focus(); location.hash = '#/tickets' }
      } catch { /* ignore */ }
    }
  }, [need, notifyOn])

  const toggleDesktopNotify = async () => {
    if (notifyOn) {
      setNotifyOn(false)
      try { localStorage.setItem('sa-desktop-notify', '0') } catch { /* ignore */ }
      toast('已关闭桌面与提示音提醒')
      return
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { await Notification.requestPermission() } catch { /* ignore */ }
    }
    setNotifyOn(true)
    try { localStorage.setItem('sa-desktop-notify', '1') } catch { /* ignore */ }
    toast('已开启待处理桌面与提示音提醒')
  }

  const pickTheme = (mode: ThemeMode) => {
    theme.setMode(mode)
    setThemePopOpen(false)
    const found = THEME_OPTIONS.find(x => x.id === mode)
    if (found) toast(`已切换至「${found.label}」`)
  }

  const cycleThemeWithToast = () => {
    const order: ThemeMode[] = ['carbon', 'obsidian', 'light']
    const next = order[(order.indexOf(theme.mode) + 1) % order.length]!
    pickTheme(next)
  }

  const summonPetDeck = (tab?: 'approvals' | 'insights' | 'copilot') => {
    const targetTab = tab ?? (need > 0 || (b?.approvals?.total ?? 0) > 0 ? 'approvals' : 'insights')
    window.dispatchEvent(new CustomEvent('ghosyn-pet-open', { detail: { tab: targetTab } }))
  }

  const currentDomain = isTicketDetail ? 'tasks' : (NAV_BY_KEY[routeKey]?.domain ?? 'core')
  const isTasksTab = currentDomain === 'tasks'
  const isCapTab = currentDomain === 'capabilities'
  const isMoreTab = !isDirector && !isWorkbench && !isTasksTab && !isCapTab

  const sidebarSections = useMemo(() => SIDEBAR_SECTIONS.map(sec => ({
    title: sec.title,
    items: sec.keys
      .map(k => NAV_BY_KEY[k])
      .filter((x): x is NonNullable<typeof x> => Boolean(x) && isNavVisible(x, disabledPlugins)),
  })).filter(s => s.items.length > 0), [disabledPlugins])
  const isSecondaryRoute = !isTicketDetail && !SIDEBAR_PRIMARY_KEYS.has(routeKey)

  const pluginsReady = pluginsPoll.d !== undefined || Boolean(pluginsPoll.err)
  const pluginStateValue = useMemo<PluginStateValue>(
    () => ({ disabled: disabledPlugins, ready: pluginsReady }),
    [disabledPlugins, pluginsReady],
  )
  const liveValue = useMemo(
    () => ({ board: live.board, live: live.live, err: live.err, skew: live.skew }),
    [live.board, live.live, live.err, live.skew],
  )

  const shellClass = [
    'app-shell',
    isDirector ? 'is-director' : isWorkbench ? 'is-workbench' : 'is-subpage',
    collapsed ? 'is-collapsed' : '',
    kbOpen ? 'is-kb-open' : '',
  ].filter(Boolean).join(' ')

  const anyOverlayOpen = toolsOpen || drawerOpen || cmdOpen || themePopOpen || shortcutsOpen
  const mobileReceded = isMobile && (drawerOpen || petSheetOpen || cmdOpen || toolsOpen)
  const petBtnTone = health.tone === 'bad' ? 'is-bad' : health.tone === 'warn' || need > 0 ? 'is-warn' : ''
  const petScoreTone = health.tone === 'bad' ? 'is-bad' : health.tone === 'warn' ? 'is-warn' : ''

  return (
    <LiveContext.Provider value={liveValue}>
      <PluginStateContext.Provider value={pluginStateValue}>
      <div className={shellClass}>
        {/* ============ PC 端可折叠商业级应用侧边栏 ============ */}
        <aside className={themePopOpen ? 'aside only-desktop has-pop' : 'aside only-desktop'} aria-label="主导航">
          <div className="aside__head">
            <a
              className="aside__brand"
              href="#/director"
              title="Ghosyn 指挥台"
              onPointerEnter={() => prefetchRoute('director')}
            >
              <GhosynMark size={28} />
              {!collapsed && (
                <span className="aside__brandtxt">
                  <b>Ghosyn</b>
                  <small>
                    <i className="live-dot" data-on={live.live} />
                    {liveWord}
                  </small>
                </span>
              )}
            </a>
            <button
              type="button"
              className="aside__collapse"
              title={collapsed ? '展开侧边栏' : '收起为图标轨'}
              aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
              onClick={toggleCollapsed}
            >
              <Icon name={collapsed ? 'expand' : 'collapse'} size={15} />
            </button>
          </div>

          <div className="aside__cta">
            <button
              type="button"
              className="aside__newbtn"
              title="新建智能体（网页 / 微信 / 飞书 / QQ · Alt+N）"
              aria-label="新建智能体"
              onClick={triggerNewChat}
            >
              <Icon name="new" size={16} stroke={2.1} />
              {!collapsed && <span>新建智能体</span>}
            </button>
            {!collapsed && (
              <button
                type="button"
                className="aside__kbtn"
                title="全局超级命令面板（⌘K / Ctrl+K）"
                aria-label="全局搜索"
                onClick={() => setCmdOpen(true)}
              >
                <Icon name="search" size={14} />
                <kbd>⌘K</kbd>
              </button>
            )}
          </div>

          <nav className="aside__nav" aria-label="核心导航">
            {sidebarSections.map(sec => (
              <div key={sec.title} className="aside__sec">
                {!collapsed && <div className="aside__seclabel">{sec.title}</div>}
                {sec.items.map(item => {
                  const active = (isTicketDetail && item.key === 'tickets')
                    || (!isTicketDetail && routeKey === item.key)
                  const badge = item.key === 'director' && need > 0
                    ? { n: need, tone: 'warn' as const }
                    : item.key === 'workbench' && running > 0
                      ? { n: running, tone: 'run' as const }
                      : null
                  return (
                    <a
                      key={item.key}
                      href={`#/${item.key}`}
                      className={active ? 'aside__item is-active' : 'aside__item'}
                      aria-current={active ? 'page' : undefined}
                      title={collapsed ? item.label : undefined}
                      onPointerEnter={() => prefetchRoute(item.key)}
                      onFocus={() => prefetchRoute(item.key)}
                    >
                      <Icon name={item.icon} size={18} />
                      {!collapsed && <span className="aside__label">{item.label}</span>}
                      {badge && <span className={`aside__badge is-${badge.tone}`}>{badge.n}</span>}
                    </a>
                  )
                })}
              </div>
            ))}

            <div className="aside__sec">
              <button
                type="button"
                className={toolsOpen || isSecondaryRoute ? 'aside__item is-active' : 'aside__item'}
                title={collapsed ? '全部功能模块' : undefined}
                onClick={() => setToolsOpen(true)}
              >
                <Icon name="grid" size={18} />
                {!collapsed && <span className="aside__label">全部模块</span>}
              </button>
            </div>
          </nav>

          <div className="aside__foot">
            {collapsed && (
              <button
                type="button"
                className="aside__tool"
                title="全局搜索（⌘K / Ctrl+K）"
                aria-label="全局搜索"
                onClick={() => setCmdOpen(true)}
              >
                <Icon name="search" size={16} />
              </button>
            )}
            <button
              type="button"
              className="aside__tool"
              title="快捷键与手势速查（Shift+?）"
              aria-label="快捷键速查"
              onClick={() => setShortcutsOpen(true)}
            >
              <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>?</span>
            </button>
            <button
              type="button"
              className={notifyOn ? 'aside__tool is-on' : 'aside__tool'}
              title={notifyOn ? '桌面与提示音提醒已开启' : '开启待处理桌面提醒'}
              aria-label="桌面提醒开关"
              onClick={toggleDesktopNotify}
            >
              <Icon name="bell" size={16} />
            </button>
            <div className="aside__themewrap">
              <button
                type="button"
                className={themePopOpen ? 'aside__tool is-on' : 'aside__tool'}
                title={`切换界面主题（当前：${theme.label}）`}
                aria-label={`切换主题（当前：${theme.label}）`}
                aria-expanded={themePopOpen}
                onClick={() => setThemePopOpen(v => !v)}
              >
                <Icon name={theme.dark ? 'moon' : 'sun'} size={16} />
              </button>
              {themePopOpen && (
                <>
                  <div className="pop-backdrop" onClick={() => setThemePopOpen(false)} aria-hidden="true" />
                  <div className="theme-pop" role="menu" aria-label="选择界面主题">
                    <span className="theme-pop__label">界面外观</span>
                    {THEME_OPTIONS.map(t => (
                      <button
                        key={t.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={theme.mode === t.id}
                        className={theme.mode === t.id ? 'theme-pop__opt is-on' : 'theme-pop__opt'}
                        onClick={() => pickTheme(t.id)}
                      >
                        <i className="theme-dot" style={{ background: t.swatch }} />
                        <span>
                          <b>{t.label}</b>
                          <small>{t.desc}</small>
                        </span>
                        {theme.mode === t.id && <Icon name="check" size={14} />}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <button
              type="button"
              className="aside__tool"
              title="退出登录"
              aria-label="退出登录"
              onClick={onLogout}
            >
              <Icon name="logout" size={16} />
            </button>
          </div>
        </aside>

        {/* ============ 主应用视口 ============ */}
        <div className={mobileReceded ? 'app-viewport is-receded' : 'app-viewport'}>
          {/* 移动端精简顶栏（48px） */}
          <header className="mbar only-mobile">
            <div className="mbar__left">
              {isTicketDetail ? (
                <a className="mbar__btn" href="#/tickets" aria-label="返回任务列表">
                  <Icon name="back" size={19} />
                </a>
              ) : (
                <a className="mbar__brand" href="#/director" aria-label="回到 GY 智能体首页">
                  <GhosynMark size={24} />
                </a>
              )}
              <div className="mbar__titlewrap">
                <span className="mbar__title">{pageLabel}</span>
                <i className="live-dot" data-on={live.live} title={liveWord} />
              </div>
            </div>
            <div className="mbar__tools">
              {isDirector ? (
                <button
                  type="button"
                  className="mbar__cta"
                  aria-label="新建智能体"
                  onClick={triggerNewChat}
                >
                  + 新建智能体
                </button>
              ) : (
                <button
                  type="button"
                  className={`mbar__cta ${petBtnTone}`}
                  aria-label="打开 GY 随身舱"
                  onClick={() => summonPetDeck()}
                >
                  随身舱{b ? ` ${health.score}` : ''}
                </button>
              )}
              <button type="button" className="mbar__btn" aria-label="全局搜索" onClick={() => setCmdOpen(true)}>
                <Icon name="search" size={18} />
              </button>
              <button
                type="button"
                className="mbar__btn"
                aria-label={`切换主题（当前：${theme.label}）`}
                onClick={cycleThemeWithToast}
              >
                <Icon name={theme.dark ? 'moon' : 'sun'} size={18} />
              </button>
            </div>
          </header>

          {/* 后台切回 / 断流重连补偿提示条 */}
          {live.resyncing && (
            <div className="sse-resync-bar" role="status" aria-live="polite">
              <span className="sse-resync-bar__dot" aria-hidden="true" />
              <span>网络已恢复 · 正在同步后台期间的最新态势…</span>
            </div>
          )}

          {/* 移动端同域快速切换条（仅多子页域显示） */}
          {isMobile && domainTabs.length > 1 && !isTicketDetail && (
            <nav ref={msubtabsRef} className="msubtabs only-mobile" aria-label="子模块切换">
              {domainTabs.map(tab => (
                <a
                  key={tab.key}
                  href={`#/${tab.key}`}
                  className={routeKey === tab.key ? 'msubtabs__item is-active' : 'msubtabs__item'}
                  aria-current={routeKey === tab.key ? 'page' : undefined}
                  onPointerEnter={() => prefetchRoute(tab.key)}
                >
                  {tab.shortLabel}
                </a>
              ))}
            </nav>
          )}

          {/* PC 端上下文顶栏（非 GY 智能体页面展示子域导航 + 实时态势 + 智能健康直达 + 搜索） */}
          {!isDirector && (
            <header className="subbar only-desktop" role="banner">
              <div className="subbar__left">
                {domainTabs.length > 0 ? (
                  <nav className="subbar__tabs" aria-label="同域功能导航">
                    {domainTabs.map(tab => {
                      const active = routeKey === tab.key || (isTicketDetail && tab.key === 'tickets')
                      return (
                        <a
                          key={tab.key}
                          href={`#/${tab.key}`}
                          aria-current={active ? 'page' : undefined}
                          onPointerEnter={() => prefetchRoute(tab.key)}
                          onFocus={() => prefetchRoute(tab.key)}
                        >
                          {tab.shortLabel}
                        </a>
                      )
                    })}
                  </nav>
                ) : (
                  <div className="subbar__crumb">
                    <b>{pageLabel}</b>
                    {isWorkbench && (
                      <span className="meta">多引擎实时执行流 · Diff · 预览沙箱</span>
                    )}
                  </div>
                )}
              </div>
              <div className="subbar__right">
                <button
                  type="button"
                  className={`subbar__petbtn ${petBtnTone}`}
                  title="打开 Ghosyn 智能随身工作舱与系统体检（Ctrl+Shift+G）"
                  onClick={() => summonPetDeck()}
                >
                  <i className="live-dot" data-on={live.live} />
                  <span>{b ? `健康 ${health.grade}` : liveWord}</span>
                  {b && <span className={`subbar__petscore ${petScoreTone}`}>{health.score}</span>}
                  {b && <span className="mono subbar__slots">· {b.slots.used}/{b.slots.max}</span>}
                </button>
                <button type="button" className="subbar__search" onClick={() => setCmdOpen(true)}>
                  <Icon name="search" size={14} />
                  <span>搜索 / &gt; 动作 / ? 问宠…</span>
                  <kbd>⌘K</kbd>
                </button>
              </div>
            </header>
          )}

          {/* 页面主内容容器 */}
          <main ref={mainRef} className="app-main">
            {isDirector || isWorkbench ? (
              children
            ) : (
              <div className="app-subpage">
                {isCheckingPlugin ? (
                  <div className="page"><Skeleton rows={4} /></div>
                ) : isRouteDisabled && routeNav && guardPluginId ? (
                  <PluginDisabledNotice
                    item={routeNav}
                    pluginId={guardPluginId}
                    plugin={pluginById.get(guardPluginId)}
                    onEnabled={pluginsPoll.reload}
                  />
                ) : (
                  children
                )}
              </div>
            )}
          </main>

          {/* 移动端原生 5 格底部导航栏 */}
          <nav className="mtabbar only-mobile" aria-label="底部主导航">
            <a
              href="#/director"
              className={isDirector ? 'mtabbar__item is-active' : 'mtabbar__item'}
              aria-current={isDirector ? 'page' : undefined}
              onPointerEnter={() => prefetchRoute('director')}
            >
              <span className="mtabbar__ic">
                <Icon name="director" size={20} />
                {need > 0 && <i className="mtabbar__badge is-warn">{need > 9 ? '9+' : need}</i>}
              </span>
              <span>GY 智能体</span>
            </a>
            <a
              href="#/workbench"
              className={isWorkbench ? 'mtabbar__item is-active' : 'mtabbar__item'}
              aria-current={isWorkbench ? 'page' : undefined}
              onPointerEnter={() => prefetchRoute('workbench')}
            >
              <span className="mtabbar__ic">
                <Icon name="workbench" size={20} />
                {running > 0 && <i className="mtabbar__badge is-run">{running > 9 ? '9+' : running}</i>}
              </span>
              <span>工作台</span>
            </a>
            <a
              href="#/tickets"
              className={isTasksTab ? 'mtabbar__item is-active' : 'mtabbar__item'}
              aria-current={isTasksTab ? 'page' : undefined}
              onPointerEnter={() => prefetchRoute('tickets')}
            >
              <span className="mtabbar__ic"><Icon name="tickets" size={20} /></span>
              <span>任务</span>
            </a>
            <a
              href="#/hub"
              className={isCapTab ? 'mtabbar__item is-active' : 'mtabbar__item'}
              aria-current={isCapTab ? 'page' : undefined}
              onPointerEnter={() => prefetchRoute('hub')}
            >
              <span className="mtabbar__ic"><Icon name="hub" size={20} /></span>
              <span>能力</span>
            </a>
            <button
              type="button"
              className={drawerOpen || isMoreTab ? 'mtabbar__item is-active' : 'mtabbar__item'}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <span className="mtabbar__ic"><Icon name="grid" size={20} /></span>
              <span>更多</span>
            </button>
          </nav>
        </div>

        {/* PC 端全部功能弹窗 */}
        {toolsOpen && (
          <Sheet title="全部功能与专业工作台" onClose={() => setToolsOpen(false)} wide>
            <div className="tools-groups">
              {NAV_GROUPS_ORDER.map(groupName => {
                const visible = NAV_ITEMS.filter(item => item.group === groupName && isNavVisible(item, disabledPlugins))
                if (visible.length === 0) return null
                return (
                  <div key={groupName} className="tools-group">
                    <h4>{groupName}</h4>
                    <div className="tools-grid">
                      {visible.map(item => (
                        <a
                          key={item.key}
                          href={`#/${item.key}`}
                          className={routeKey === item.key ? 'tools-item is-on' : 'tools-item'}
                          onPointerEnter={() => prefetchRoute(item.key)}
                          onClick={() => setToolsOpen(false)}
                        >
                          <Icon name={item.icon} size={17} />
                          <span>
                            <b>{item.label}</b>
                            <small>{item.desc}</small>
                          </span>
                        </a>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </Sheet>
        )}

        {/* 移动端全功能应用抽屉 */}
        {drawerOpen && (
          <div className="sdrawer-mask" onClick={e => { if (e.target === e.currentTarget) setDrawerOpen(false) }}>
            <aside className="sdrawer" role="dialog" aria-modal="true" aria-label="全部功能与设置">
              <div className="sdrawer__head">
                <div className="sdrawer__brand">
                  <GhosynMark size={26} />
                  <div>
                    <b>Ghosyn</b>
                    <span className="meta">
                      {live.live ? '实时在线' : liveWord}
                      {b ? ` · 工位 ${b.slots.used}/${b.slots.max}` : ''}
                    </span>
                  </div>
                </div>
                <button type="button" className="ghost small" aria-label="关闭菜单" onClick={() => setDrawerOpen(false)}>
                  <Icon name="x" size={18} />
                </button>
              </div>

              <div className="sdrawer__quick">
                <button type="button" className="primary wide" onClick={triggerNewChat}>
                  <Icon name="new" size={15} />新建智能体
                </button>
                <a className="btn wide" href="#/new" onClick={() => setDrawerOpen(false)}>
                  <Icon name="tickets" size={15} />直接派发工单
                </a>
              </div>

              <div className="sdrawer__body">
                {NAV_GROUPS_ORDER.map(groupName => {
                  const visible = NAV_ITEMS.filter(item => item.group === groupName && isNavVisible(item, disabledPlugins))
                  if (visible.length === 0) return null
                  return (
                    <div key={groupName} className="sdrawer__group">
                      <span className="sdrawer__glabel">{groupName}</span>
                      <div className="sdrawer__grid">
                        {visible.map(item => (
                          <a
                            key={item.key}
                            href={`#/${item.key}`}
                            className={routeKey === item.key ? 'sdrawer__link is-on' : 'sdrawer__link'}
                            onClick={() => setDrawerOpen(false)}
                          >
                            <Icon name={item.icon} size={17} />
                            <span>{item.shortLabel}</span>
                            {item.key === 'director' && need > 0 && <span className="nb need">{need}</span>}
                            {item.key === 'workbench' && running > 0 && <span className="nb run">{running}</span>}
                          </a>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className="sdrawer__foot">
                <div className="sdrawer__themes">
                  {THEME_OPTIONS.map(t => (
                    <button
                      key={t.id}
                      type="button"
                      className={theme.mode === t.id ? 'cmd-theme is-on' : 'cmd-theme'}
                      onClick={() => pickTheme(t.id)}
                    >
                      <i className="theme-dot" style={{ background: t.swatch }} />
                      <span>{t.label}</span>
                    </button>
                  ))}
                </div>
                <div className="sdrawer__footacts">
                  <button type="button" className="ghost small" onClick={toggleDesktopNotify}>
                    <Icon name="bell" size={15} />{notifyOn ? '已开启提醒' : '开启提醒'}
                  </button>
                  <button type="button" className="ghost small danger" onClick={() => { setDrawerOpen(false); onLogout() }}>
                    <Icon name="logout" size={15} />退出登录
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        <SelectionQuickBar disabled={kbOpen || anyOverlayOpen} />
        <GhosynPet
          kbOpen={kbOpen}
          modalOpen={anyOverlayOpen}
          routeKey={routeKey}
          hash={hash}
          isTicketDetail={isTicketDetail}
          disabledPlugins={disabledPlugins}
          onOpenCommandPalette={() => setCmdOpen(true)}
          onNewChat={triggerNewChat}
          onSelectTheme={pickTheme}
        />
        <CommandPalette
          open={cmdOpen}
          onClose={() => setCmdOpen(false)}
          themeMode={theme.mode}
          setTheme={pickTheme}
          disabledPlugins={disabledPlugins}
          onNewChat={triggerNewChat}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
        <ShortcutSheet open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        <ToastHost />
        <DialogHost />
      </div>
      </PluginStateContext.Provider>
    </LiveContext.Provider>
  )
}
