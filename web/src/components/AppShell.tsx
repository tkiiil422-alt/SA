/**
 * 商业级应用外壳（AppShell）：
 * - PC 端（>=960px）：可折叠应用侧边栏（224px 完整标签 / 64px 精简轨道）+ 48px 上下文域导航顶栏 + 全高工作视口
 * - 移动端（<960px）：48px 精简磨砂顶栏 + 子域横滑胶囊条 + 原生 5 格底部导航栏（打字弹软键盘时自动收起）+ 全功能应用抽屉
 * - 统一管理 SSE 实时态势上下文、全局 ⌘K 命令面板、主题切换与无泄漏桌面提示音
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { put } from '../api'
import { usePoll } from '../hooks'
import { GhosynMark, Icon } from '../icons'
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
import {
  DialogHost,
  Sheet,
  Skeleton,
  THEME_OPTIONS,
  ToastHost,
  hasOpenSheet,
  toast,
  useMediaQuery,
  useMobileKeyboardOpen,
  useTheme,
  type ThemeMode,
} from '../ui'
import { LiveContext, useLiveSource } from '../useLive'
import type { PluginDescriptor } from '../../../src/shared/api-types.ts'
import { CommandPalette } from './CommandPalette'
import { GhosynPet } from './GhosynPet'
import '../styles/ghosyn.css'

const SIDEBAR_COLLAPSE_KEY = 'sa-sidebar-collapsed-v1'
const EMPTY_PLUGIN_SET: ReadonlySet<string> = new Set()
interface PluginStateValue {
  disabled: ReadonlySet<string>
  ready: boolean
}
const DEFAULT_PLUGIN_STATE: PluginStateValue = { disabled: EMPTY_PLUGIN_SET, ready: false }
const PluginStateContext = createContext<PluginStateValue>(DEFAULT_PLUGIN_STATE)

/** 读取当前插件启用态与是否已完成首次拉取（避免受插件控制的子页在首帧误发 404 轮询）。 */
export function usePluginState(): PluginStateValue {
  return useContext(PluginStateContext)
}

/** 读取当前停用的子系统插件集合（复用 AppShell 单次轮询，避免各子页重复拉取）。 */
export function useDisabledPlugins(): ReadonlySet<string> {
  return useContext(PluginStateContext).disabled
}

/** 播放轻柔提示音并在播放后主动释放 AudioContext，防止浏览器音频上下文上限泄漏。 */
function playGentleBeep(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = 660
    gain.gain.value = 0.055
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.16)
    window.setTimeout(() => { void ctx.close().catch(() => {}) }, 260)
  } catch { /* 忽略浏览器自动播放策略拦截 */ }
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
  const kbOpen = useMobileKeyboardOpen(isMobile)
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen(v => !v)
      } else if (e.key === 'Escape') {
        // 若当前存在顶层 Sheet/确认弹窗，交由 Sheet 栈逐层关闭，避免误关底层壳层状态
        if (hasOpenSheet()) return
        setThemePopOpen(false)
        setDrawerOpen(false)
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  // 路由切换逻辑已前移至 domainTabs 声明后，确保子域变化也能同步居中激活项

  const b = live.board
  const need = b?.tickets.needsPerson ?? 0
  const running = b?.tickets.running ?? 0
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
    playGentleBeep()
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

  const triggerNewChat = () => {
    setDrawerOpen(false)
    setToolsOpen(false)
    if (isDirector) {
      window.dispatchEvent(new CustomEvent('sa-director-new-chat'))
    } else {
      // 同时写入 sessionStorage 兜底，避免 Director 懒加载分片尚未挂载时错过定时事件
      try { sessionStorage.setItem('sa-director-new-chat', '1') } catch { /* ignore */ }
      location.hash = '#/director'
      setTimeout(() => window.dispatchEvent(new CustomEvent('sa-director-new-chat')), 80)
    }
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

  return (
    <LiveContext.Provider value={liveValue}>
      <PluginStateContext.Provider value={pluginStateValue}>
      <div className={shellClass}>
        {/* ============ PC 端可折叠商业级应用侧边栏 ============ */}
        <aside className={themePopOpen ? 'aside only-desktop has-pop' : 'aside only-desktop'} aria-label="主导航">
          <div className="aside__head">
            <a className="aside__brand" href="#/director" title="Ghosyn 指挥台">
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
              title="新开对话（网页 / 飞书 / QQ）"
              aria-label="新开对话"
              onClick={triggerNewChat}
            >
              <Icon name="new" size={16} stroke={2.1} />
              {!collapsed && <span>新开对话</span>}
            </button>
            {!collapsed && (
              <button
                type="button"
                className="aside__kbtn"
                title="全局搜索与跳转（⌘K / Ctrl+K）"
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
        <div className="app-viewport">
          {/* 移动端精简顶栏（48px） */}
          <header className="mbar only-mobile">
            <div className="mbar__left">
              {isTicketDetail ? (
                <a className="mbar__btn" href="#/tickets" aria-label="返回任务列表">
                  <Icon name="back" size={19} />
                </a>
              ) : (
                <a className="mbar__brand" href="#/director" aria-label="回到SA助手首页">
                  <GhosynMark size={24} />
                </a>
              )}
              <div className="mbar__titlewrap">
                <span className="mbar__title">{pageLabel}</span>
                <i className="live-dot" data-on={live.live} title={liveWord} />
              </div>
            </div>
            <div className="mbar__tools">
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

          {/* 移动端同域快速切换条（仅多子页域显示，一键横向切换如 全部任务 / DAG / 项目 / 定时） */}
          {isMobile && domainTabs.length > 1 && !isTicketDetail && (
            <nav ref={msubtabsRef} className="msubtabs only-mobile" aria-label="子模块切换">
              {domainTabs.map(tab => (
                <a
                  key={tab.key}
                  href={`#/${tab.key}`}
                  className={routeKey === tab.key ? 'msubtabs__item is-active' : 'msubtabs__item'}
                  aria-current={routeKey === tab.key ? 'page' : undefined}
                >
                  {tab.shortLabel}
                </a>
              ))}
            </nav>
          )}

          {/* PC 端上下文顶栏（非SA助手页面展示子域导航 + 实时态势 + 搜索） */}
          {!isDirector && (
            <header className="subbar only-desktop" role="banner">
              <div className="subbar__left">
                {domainTabs.length > 0 ? (
                  <nav className="subbar__tabs" aria-label="同域功能导航">
                    {domainTabs.map(tab => {
                      const active = routeKey === tab.key || (isTicketDetail && tab.key === 'tickets')
                      return (
                        <a key={tab.key} href={`#/${tab.key}`} aria-current={active ? 'page' : undefined}>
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
                <span className="subbar__live" data-on={live.live}>
                  <i className="live-dot" data-on={live.live} />
                  <span>{liveWord}</span>
                  {b && <span className="mono subbar__slots">· {b.slots.used}/{b.slots.max} 工位</span>}
                </span>
                <button type="button" className="subbar__search" onClick={() => setCmdOpen(true)}>
                  <Icon name="search" size={14} />
                  <span>搜索或跳转…</span>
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

          {/* 移动端原生 5 格底部导航栏（单手拇指热区 >= 48px，输入法弹起时自动隐去） */}
          <nav className="mtabbar only-mobile" aria-label="底部主导航">
            <a href="#/director" className={isDirector ? 'mtabbar__item is-active' : 'mtabbar__item'} aria-current={isDirector ? 'page' : undefined}>
              <span className="mtabbar__ic">
                <Icon name="director" size={20} />
                {need > 0 && <i className="mtabbar__badge is-warn">{need > 9 ? '9+' : need}</i>}
              </span>
              <span>SA助手</span>
            </a>
            <a href="#/workbench" className={isWorkbench ? 'mtabbar__item is-active' : 'mtabbar__item'} aria-current={isWorkbench ? 'page' : undefined}>
              <span className="mtabbar__ic">
                <Icon name="workbench" size={20} />
                {running > 0 && <i className="mtabbar__badge is-run">{running > 9 ? '9+' : running}</i>}
              </span>
              <span>工作台</span>
            </a>
            <a href="#/tickets" className={isTasksTab ? 'mtabbar__item is-active' : 'mtabbar__item'} aria-current={isTasksTab ? 'page' : undefined}>
              <span className="mtabbar__ic"><Icon name="tickets" size={20} /></span>
              <span>任务</span>
            </a>
            <a href="#/hub" className={isCapTab ? 'mtabbar__item is-active' : 'mtabbar__item'} aria-current={isCapTab ? 'page' : undefined}>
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
                  <Icon name="new" size={15} />新开SA助手对话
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

        <GhosynPet
          kbOpen={kbOpen}
          modalOpen={toolsOpen || drawerOpen || cmdOpen || themePopOpen}
          routeKey={routeKey}
        />
        <CommandPalette
          open={cmdOpen}
          onClose={() => setCmdOpen(false)}
          themeMode={theme.mode}
          setTheme={pickTheme}
          disabledPlugins={disabledPlugins}
          onNewChat={triggerNewChat}
        />
        <ToastHost />
        <DialogHost />
      </div>
      </PluginStateContext.Provider>
    </LiveContext.Provider>
  )
}
