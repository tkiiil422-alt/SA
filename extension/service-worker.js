/**
 * Ghosyn Chrome 伴侣扩展 Service Worker（Manifest V3 严格规范）：
 * - 零全局易失内存状态：全部配置、态势快照、通知去重均持久化至 chrome.storage.local / session
 * - 使用 chrome.alarms 定时心跳轮询（绝不使用 setInterval）
 * - 点击工具栏图标通过 chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }) 打开侧边栏
 * - 支持右键划词/页面发送、Omnibox 地址栏 `ghosyn <指令>`、键盘快捷键与带确认反馈的桌面通知
 * - 全部采用 async/await 与规范错误兜底，onMessage 异步路径明确 return true
 */

const DEFAULT_CONFIG = {
  baseUrl: 'http://localhost:3000',
  apiKey: '',
  petEnabled: true,
  notificationsEnabled: true,
  pollMinutes: 1,
}

const ALARM_POLL = 'ghosyn-overview-poll'
const STORAGE_CONFIG = 'ghosynConfig'
const STORAGE_SNAPSHOT = 'ghosynLastSnapshot'
const STORAGE_PENDING_PROMPT = 'ghosynPendingPrompt'
const STORAGE_TRUSTED_SITES = 'ghosynTrustedSites'
const STORAGE_SHARED_TABS = 'ghosynSharedTabIds'
const STORAGE_GROUP_ID = 'ghosynSharedGroupId'
const SESSION_NOTIFIED_KEY = 'ghosynNotifiedSig'
const SHARED_GROUP_TITLE = 'Ghosyn 协同'

function originOfUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    return u.origin
  } catch {
    return ''
  }
}

async function getTrustedSites() {
  const data = await chrome.storage.local.get(STORAGE_TRUSTED_SITES)
  return Array.isArray(data?.[STORAGE_TRUSTED_SITES]) ? data[STORAGE_TRUSTED_SITES] : []
}

async function setTrustedSites(sites) {
  const unique = [...new Set(sites.filter(s => typeof s === 'string' && s.startsWith('http')))]
  await chrome.storage.local.set({ [STORAGE_TRUSTED_SITES]: unique })
  return unique
}

async function getSharedTabIds() {
  const data = await chrome.storage.local.get(STORAGE_SHARED_TABS)
  return Array.isArray(data?.[STORAGE_SHARED_TABS]) ? data[STORAGE_SHARED_TABS].filter(n => Number.isInteger(n)) : []
}

async function setSharedTabIds(ids) {
  const unique = [...new Set(ids.filter(n => Number.isInteger(n)))]
  await chrome.storage.local.set({ [STORAGE_SHARED_TABS]: unique })
  return unique
}

async function notifyTabCollabHighlight(tabId, shared, trusted) {
  if (!tabId) return
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'GHOSYN_COLLAB_HIGHLIGHT', shared, trusted })
  } catch { /* 页面未加载 content script 时忽略 */ }
}

async function syncSharedTabsWithBackend() {
  const [sharedIds, trustedSites] = await Promise.all([getSharedTabIds(), getTrustedSites()])
  const trustedSet = new Set(trustedSites)
  const allTabs = await chrome.tabs.query({})
  const aliveIds = new Set(allTabs.map(t => t.id).filter(Number.isInteger))
  const nextIds = sharedIds.filter(id => aliveIds.has(id))
  if (nextIds.length !== sharedIds.length) {
    await setSharedTabIds(nextIds)
  }
  const sharedSet = new Set(nextIds)
  const payloadTabs = allTabs
    .filter(t => t.id && sharedSet.has(t.id))
    .map(t => {
      const origin = originOfUrl(t.url)
      return {
        tabId: t.id,
        windowId: t.windowId,
        groupId: t.groupId,
        title: t.title || '',
        url: t.url || '',
        origin,
        active: Boolean(t.active),
        trusted: Boolean(origin && trustedSet.has(origin)),
      }
    })
  try {
    await apiRequest('api/browser/extension/tabs', { method: 'POST', body: { tabs: payloadTabs } })
  } catch { /* 离线时不阻断扩展操作 */ }
  return payloadTabs
}

async function toggleSiteTrust(origin, label = '') {
  if (!origin) throw new Error('当前标签页不是可放行的公网网页')
  const current = await getTrustedSites()
  const exists = current.includes(origin)
  const next = exists ? current.filter(s => s !== origin) : [...current, origin]
  await setTrustedSites(next)
  try {
    if (exists) {
      await apiRequest(`api/browser/sites?origin=${encodeURIComponent(origin)}`, { method: 'DELETE' })
    } else {
      await apiRequest('api/browser/sites', {
        method: 'POST',
        body: { origin, source: 'chrome_extension', label: label || new URL(origin).host },
      })
    }
  } catch { /* 控制台未在线时仍保留本地放行记录 */ }
  const sharedTabs = await syncSharedTabsWithBackend()
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true })
  const activeTab = activeTabs[0]
  if (activeTab?.id && originOfUrl(activeTab.url) === origin) {
    const sharedIds = await getSharedTabIds()
    await notifyTabCollabHighlight(activeTab.id, sharedIds.includes(activeTab.id), !exists)
  }
  return { origin, trusted: !exists, trustedSites: next, sharedTabs }
}

async function toggleShareTab(tab) {
  if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error('仅支持将普通 HTTP/HTTPS 网页加入共享标签组')
  }
  const origin = originOfUrl(tab.url)
  const [sharedIds, trustedSites, storedGroup] = await Promise.all([
    getSharedTabIds(),
    getTrustedSites(),
    chrome.storage.local.get(STORAGE_GROUP_ID),
  ])
  const isShared = sharedIds.includes(tab.id)
  if (isShared) {
    const nextIds = sharedIds.filter(id => id !== tab.id)
    await setSharedTabIds(nextIds)
    try {
      await chrome.tabs.ungroup(tab.id)
    } catch { /* 标签页可能已手工移出分组 */ }
    await notifyTabCollabHighlight(tab.id, false, trustedSites.includes(origin))
    const sharedTabs = await syncSharedTabsWithBackend()
    await showPageToast(tab.id, '已将该标签页移出「Ghosyn 协同」共享组', 'info')
    return { shared: false, sharedTabs }
  }

  let groupId = storedGroup?.[STORAGE_GROUP_ID]
  try {
    if (typeof groupId === 'number' && groupId >= 0) {
      groupId = await chrome.tabs.group({ tabIds: [tab.id], groupId })
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tab.id] })
    }
    await chrome.tabGroups.update(groupId, { title: SHARED_GROUP_TITLE, color: 'cyan', collapsed: false })
    await chrome.storage.local.set({ [STORAGE_GROUP_ID]: groupId })
  } catch {
    try {
      groupId = await chrome.tabs.group({ tabIds: [tab.id] })
      await chrome.tabGroups.update(groupId, { title: SHARED_GROUP_TITLE, color: 'cyan', collapsed: false })
      await chrome.storage.local.set({ [STORAGE_GROUP_ID]: groupId })
    } catch { /* 某些受限窗口环境回退仅高亮页面边框 */ }
  }
  const nextIds = await setSharedTabIds([...sharedIds, tab.id])
  await notifyTabCollabHighlight(tab.id, true, trustedSites.includes(origin))
  const sharedTabs = await syncSharedTabsWithBackend()
  await showPageToast(tab.id, '已加入「Ghosyn 协同」高亮共享标签组', 'success')
  return { shared: true, sharedTabIds: nextIds, sharedTabs }
}

const inFlightCommandIds = new Set()

async function pollExtensionCommands() {
  try {
    const res = await apiRequest('api/browser/extension/commands', { method: 'GET' })
    const cmds = Array.isArray(res?.items) ? res.items : []
    for (const cmd of cmds) {
      if (!cmd?.id || inFlightCommandIds.has(cmd.id)) continue
      inFlightCommandIds.add(cmd.id)
      try {
        if (cmd.action === 'focus') {
          await chrome.tabs.update(cmd.tabId, { active: true })
          await apiRequest('api/browser/extension/commands', { method: 'POST', body: { commandId: cmd.id, ok: true, result: { focused: true } } })
        } else if (cmd.action === 'read') {
          const results = await chrome.scripting.executeScript({
            target: { tabId: cmd.tabId },
            func: () => ({
              title: document.title,
              url: location.href,
              text: ((document.querySelector('main, article, [role="main"]') || document.body)?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 3000),
            }),
          })
          await apiRequest('api/browser/extension/commands', { method: 'POST', body: { commandId: cmd.id, ok: true, result: results?.[0]?.result || {} } })
        } else if (cmd.action === 'highlight') {
          await notifyTabCollabHighlight(cmd.tabId, true, true)
          await apiRequest('api/browser/extension/commands', { method: 'POST', body: { commandId: cmd.id, ok: true } })
        }
      } catch (err) {
        await apiRequest('api/browser/extension/commands', {
          method: 'POST',
          body: { commandId: cmd.id, ok: false, result: { error: err instanceof Error ? err.message : String(err) } },
        }).catch(() => {})
      } finally {
        inFlightCommandIds.delete(cmd.id)
      }
    }
  } catch { /* 控制台未连接时跳过 */ }
}

function normalizeBaseUrl(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '')
  return clean || DEFAULT_CONFIG.baseUrl
}

async function getConfig() {
  const data = await chrome.storage.local.get(STORAGE_CONFIG)
  const saved = data?.[STORAGE_CONFIG] || {}
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    baseUrl: normalizeBaseUrl(saved.baseUrl || DEFAULT_CONFIG.baseUrl),
  }
}

async function saveConfig(partial) {
  const current = await getConfig()
  const next = {
    ...current,
    ...partial,
    baseUrl: normalizeBaseUrl(partial.baseUrl ?? current.baseUrl),
  }
  await chrome.storage.local.set({ [STORAGE_CONFIG]: next })
  return next
}

async function apiRequest(path, options = {}) {
  const cfg = await getConfig()
  const cleanPath = String(path || '').replace(/^\/+/, '')
  const url = `${cfg.baseUrl}/${cleanPath}`
  const headers = {
    Accept: 'application/json',
    ...(options.headers || {}),
  }
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }
  if (options.method && options.method.toUpperCase() !== 'GET') {
    headers['content-type'] = headers['content-type'] || 'application/json'
    headers['x-sa-request'] = '1'
  }
  const resp = await fetch(url, {
    method: options.method || 'GET',
    headers,
    credentials: cfg.apiKey ? 'omit' : 'include',
    ...(options.body !== undefined ? { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) } : {}),
  })
  const text = await resp.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = { raw: text }
  }
  if (!resp.ok) {
    const errMsg = (json && typeof json.message === 'string' && json.message) || `HTTP ${resp.status}`
    throw new Error(errMsg)
  }
  return json
}

function summarizeSnapshot(overview) {
  const approvalsTotal = overview?.approvals?.total ?? 0
  const needsPerson = overview?.tickets?.needsPerson ?? 0
  const pending = approvalsTotal + needsPerson
  const running = (overview?.tickets?.running ?? 0) + (overview?.director?.busyCount ?? 0)
  const openCircuits = overview?.modelHealth?.openCircuits?.length ?? 0
  const hardAlert = Boolean(
    (overview?.upstream && overview.upstream.ok === false)
    || openCircuits > 0
    || (overview?.alerts || []).some(a => a.level === 'error'),
  )
  const paused = Boolean(overview?.paused)
  const state = paused
    ? 'paused'
    : hardAlert
      ? 'alert'
      : pending > 0
        ? 'needs_person'
        : running >= 2
          ? 'multi_running'
          : running === 1
            ? 'running'
            : 'idle'
  return { state, pending, running, openCircuits, hardAlert, paused }
}

async function updateBadgeFromSnapshot(overview, online = true) {
  if (!online) {
    await chrome.action.setBadgeText({ text: 'OFF' })
    await chrome.action.setBadgeBackgroundColor({ color: '#64748B' })
    return
  }
  const s = summarizeSnapshot(overview)
  if (s.hardAlert) {
    await chrome.action.setBadgeText({ text: '!' })
    await chrome.action.setBadgeBackgroundColor({ color: '#EB5757' })
  } else if (s.pending > 0) {
    await chrome.action.setBadgeText({ text: s.pending > 9 ? '9+' : String(s.pending) })
    await chrome.action.setBadgeBackgroundColor({ color: '#E6A23C' })
  } else if (s.running > 0) {
    await chrome.action.setBadgeText({ text: s.running > 9 ? '9+' : String(s.running) })
    await chrome.action.setBadgeBackgroundColor({ color: '#2AC27E' })
  } else {
    await chrome.action.setBadgeText({ text: '' })
  }
}

async function notifyIfUrgent(overview, cfg) {
  if (!cfg.notificationsEnabled) return
  const s = summarizeSnapshot(overview)
  if (!s.hardAlert && s.pending === 0) return
  const sig = `${s.state}:${s.pending}:${s.openCircuits}`
  const sess = await chrome.storage.session.get(SESSION_NOTIFIED_KEY)
  if (sess?.[SESSION_NOTIFIED_KEY] === sig) return
  await chrome.storage.session.set({ [SESSION_NOTIFIED_KEY]: sig })

  const title = s.hardAlert ? 'Ghosyn 检测到系统异常告警' : `Ghosyn 有 ${s.pending} 项待你拍板`
  const message = s.hardAlert
    ? (overview?.modelHealth?.openCircuits?.[0]?.ref
      ? `模型 ${overview.modelHealth.openCircuits[0].ref} 已触发熔断冷却，点击侧边栏一键重置。`
      : '请打开 Ghosyn 随身工作舱排查系统告警。')
    : '打开 Ghosyn 侧边栏即可原地批准高危操作、密钥申请或 DAG 放行。'

  try {
    await chrome.notifications.create(`ghosyn-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message,
    })
  } catch { /* 忽略通知权限未授予场景 */ }
}

async function broadcastSnapshotToTabs(snapshot) {
  try {
    const tabs = await chrome.tabs.query({})
    for (const tab of tabs) {
      if (tab.id && tab.url && /^https?:\/\//i.test(tab.url)) {
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'GHOSYN_SNAPSHOT', snapshot })
        } catch { /* 目标页可能未挂载 content script */ }
      }
    }
  } catch { /* ignore */ }
}

async function pollOverview() {
  const cfg = await getConfig()
  try {
    const [overview, openRes, endedRes] = await Promise.all([
      apiRequest('api/overview'),
      apiRequest('api/tickets?status=open&limit=25'),
      apiRequest('api/tickets?status=ended&limit=6'),
    ])
    const board = {
      ...overview,
      open: openRes?.items || [],
      ended: endedRes?.items || [],
    }
    const snapshot = {
      online: true,
      updatedAt: new Date().toISOString(),
      summary: summarizeSnapshot(board),
      board,
      error: '',
    }
    await chrome.storage.local.set({ [STORAGE_SNAPSHOT]: snapshot })
    await updateBadgeFromSnapshot(board, true)
    await notifyIfUrgent(board, cfg)
    await broadcastSnapshotToTabs(snapshot)
    await syncSharedTabsWithBackend()
    await pollExtensionCommands()
    return snapshot
  } catch (err) {
    const snapshot = {
      online: false,
      updatedAt: new Date().toISOString(),
      summary: { state: 'idle', pending: 0, running: 0, openCircuits: 0, hardAlert: false, paused: false },
      board: null,
      error: err instanceof Error ? err.message : String(err),
    }
    await chrome.storage.local.set({ [STORAGE_SNAPSHOT]: snapshot })
    await updateBadgeFromSnapshot(null, false)
    return snapshot
  }
}

async function showPageToast(tabId, text, tone = 'info') {
  if (tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'GHOSYN_TOAST', text, tone })
      return
    } catch { /* 降级为系统通知 */ }
  }
  try {
    await chrome.notifications.create(`ghosyn-toast-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title: 'Ghosyn 伴侣',
      message: text,
    })
  } catch { /* ignore */ }
}

async function queuePromptAndOpenPanel(tab, promptText, autoSend = false, tabName = 'copilot') {
  await chrome.storage.local.set({
    [STORAGE_PENDING_PROMPT]: {
      id: Date.now(),
      text: promptText,
      autoSend,
      tabName,
      sourceUrl: tab?.url || '',
      sourceTitle: tab?.title || '',
    },
  })
  if (tab?.windowId) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId })
    } catch { /* 某些非用户手势路径下静默忽略 */ }
  }
}

async function setupContextMenus() {
  try {
    await chrome.contextMenus.removeAll()
    chrome.contextMenus.create({
      id: 'ghosyn-ask-selection',
      title: '发送选中内容给 Ghosyn SA助手分析',
      contexts: ['selection'],
    })
    chrome.contextMenus.create({
      id: 'ghosyn-dispatch-selection',
      title: '以选中内容极速创建 Ghosyn 工单',
      contexts: ['selection'],
    })
    chrome.contextMenus.create({
      id: 'ghosyn-feed-page',
      title: '将当前网页上下文喂给 Ghosyn 侧边栏',
      contexts: ['page'],
    })
    chrome.contextMenus.create({
      id: 'ghosyn-toggle-pet',
      title: '切换当前网页 Ghosyn 悬浮宠物精灵',
      contexts: ['page'],
    })
    chrome.contextMenus.create({
      id: 'ghosyn-trust-and-share',
      title: '一键放行当前站点并加入 Ghosyn 共享标签组',
      contexts: ['page'],
    })
  } catch { /* ignore */ }
}

async function ensureInstalledState() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
  } catch { /* ignore */ }
  await setupContextMenus()
  const cfg = await getConfig()
  await chrome.alarms.create(ALARM_POLL, { periodInMinutes: Math.max(1, Number(cfg.pollMinutes) || 1) })
  await pollOverview()
}

chrome.runtime.onInstalled.addListener(() => {
  void ensureInstalledState()
})

chrome.runtime.onStartup.addListener(() => {
  void ensureInstalledState()
})

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM_POLL) {
    void pollOverview()
  }
})

// 右键菜单交互（每项操作均有即时 Toast 反馈）
chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    try {
      if (info.menuItemId === 'ghosyn-ask-selection') {
        const text = String(info.selectionText || '').trim().slice(0, 2000)
        if (!text) return
        const prompt = `来源页面：${tab?.title || '未知页面'} (${tab?.url || ''})\n请分析以下选中内容并给出专业建议：\n\n${text}`
        await queuePromptAndOpenPanel(tab, prompt, false, 'copilot')
        await showPageToast(tab?.id, '已将选中内容送入 Ghosyn 侧边栏', 'success')
      } else if (info.menuItemId === 'ghosyn-dispatch-selection') {
        const text = String(info.selectionText || '').trim().slice(0, 2000)
        if (!text) return
        const res = await apiRequest('api/tickets', {
          method: 'POST',
          body: {
            title: `网页任务：${text.slice(0, 32)}`,
            prompt: `来自浏览器页面：${tab?.title || ''} (${tab?.url || ''})\n\n${text}`,
          },
        })
        const tid = res?.ticket?.id || res?.id || ''
        await pollOverview()
        await showPageToast(tab?.id, tid ? `已创建 Ghosyn 工单 #${tid.slice(-6)}` : '已成功派发 Ghosyn 工单', 'success')
      } else if (info.menuItemId === 'ghosyn-feed-page') {
        const prompt = `请结合我正在浏览的网页「${tab?.title || '当前页面'}」(${tab?.url || ''}) 给出关键要点梳理与后续行动建议。`
        await queuePromptAndOpenPanel(tab, prompt, false, 'copilot')
        await showPageToast(tab?.id, '已将当前网页上下文送入 Ghosyn 侧边栏', 'success')
      } else if (info.menuItemId === 'ghosyn-toggle-pet') {
        const cfg = await getConfig()
        const next = await saveConfig({ petEnabled: !cfg.petEnabled })
        if (tab?.id) {
          try {
            await chrome.tabs.sendMessage(tab.id, { type: 'GHOSYN_PET_VISIBILITY', enabled: next.petEnabled })
          } catch { /* ignore */ }
        }
        await showPageToast(tab?.id, next.petEnabled ? '已开启网页悬浮 Ghosyn 宠物' : '已隐藏网页悬浮宠物', 'info')
      } else if (info.menuItemId === 'ghosyn-trust-and-share') {
        const origin = originOfUrl(tab?.url)
        if (origin) {
          const trusted = await getTrustedSites()
          if (!trusted.includes(origin)) {
            await toggleSiteTrust(origin, tab?.title || '')
          }
        }
        const sharedIds = await getSharedTabIds()
        if (tab?.id && !sharedIds.includes(tab.id)) {
          await toggleShareTab(tab)
        } else {
          await showPageToast(tab?.id, '当前站点已放行并在「Ghosyn 协同」共享标签组中', 'success')
        }
      }
    } catch (err) {
      await showPageToast(tab?.id, `操作失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    }
  })()
})

// 快捷键命令监听
chrome.commands.onCommand.addListener(command => {
  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (command === 'open-ghosyn-panel' && tab?.windowId) {
        await chrome.sidePanel.open({ windowId: tab.windowId })
      } else if (command === 'toggle-page-pet') {
        const cfg = await getConfig()
        const next = await saveConfig({ petEnabled: !cfg.petEnabled })
        if (tab?.id) {
          try {
            await chrome.tabs.sendMessage(tab.id, { type: 'GHOSYN_PET_VISIBILITY', enabled: next.petEnabled })
          } catch { /* ignore */ }
        }
        await showPageToast(tab?.id, next.petEnabled ? '已显示 Ghosyn 悬浮宠物' : '已隐藏 Ghosyn 悬浮宠物', 'info')
      }
    } catch { /* ignore */ }
  })()
})

// 地址栏 Omnibox：`ghosyn <问题 | /工作台 | !派单内容>`
chrome.omnibox.onInputChanged.addListener((text, suggest) => {
  const q = text.trim()
  suggest([
    { content: q ? `? ${q}` : '/状态', description: q ? `向 Ghosyn SA助手发问：${q}` : '查看 Ghosyn 实时态势与工位状态' },
    { content: q ? `! ${q}` : '/工作台', description: q ? `极速创建 Ghosyn 工单：${q}` : '打开 Ghosyn 多引擎工作台' },
    { content: '/控制台', description: '在新标签页打开完整 Ghosyn Web 控制台' },
  ])
})

chrome.omnibox.onInputEntered.addListener(text => {
  void (async () => {
    const q = text.trim()
    const cfg = await getConfig()
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (q === '/工作台' || q === '/workbench') {
      await chrome.tabs.create({ url: `${cfg.baseUrl}/#/workbench` })
      return
    }
    if (q === '/控制台' || q === '/console') {
      await chrome.tabs.create({ url: `${cfg.baseUrl}/#/director` })
      return
    }
    if (q.startsWith('!')) {
      const body = q.slice(1).trim()
      if (body) {
        try {
          const res = await apiRequest('api/tickets', {
            method: 'POST',
            body: { title: body.slice(0, 40), prompt: body },
          })
          const tid = res?.ticket?.id || res?.id
          await pollOverview()
          await chrome.tabs.create({ url: tid ? `${cfg.baseUrl}/#/workbench/${encodeURIComponent(tid)}` : `${cfg.baseUrl}/#/workbench` })
          return
        } catch (err) {
          await showPageToast(tab?.id, `派单失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          return
        }
      }
    }
    const prompt = q.startsWith('?') ? q.slice(1).trim() : q
    await queuePromptAndOpenPanel(tab, prompt || '/状态', true, 'copilot')
  })()
})

// 通知点击直达完整控制台
chrome.notifications.onClicked.addListener(() => {
  void (async () => {
    const cfg = await getConfig()
    await chrome.tabs.create({ url: `${cfg.baseUrl}/#/director` })
  })()
})

// 统一消息桥接（Side Panel & Content Script 均通过 SW 代理 API，无页面 CORS/Mixed-Content 阻碍）
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void (async () => {
    try {
      if (message?.type === 'GET_STATE') {
        const cfg = await getConfig()
        const snapData = await chrome.storage.local.get([STORAGE_SNAPSHOT, STORAGE_PENDING_PROMPT])
        sendResponse({
          ok: true,
          config: cfg,
          snapshot: snapData?.[STORAGE_SNAPSHOT] || null,
          pendingPrompt: snapData?.[STORAGE_PENDING_PROMPT] || null,
        })
        return
      }
      if (message?.type === 'CONSUME_PENDING_PROMPT') {
        await chrome.storage.local.remove(STORAGE_PENDING_PROMPT)
        sendResponse({ ok: true })
        return
      }
      if (message?.type === 'SAVE_CONFIG') {
        const next = await saveConfig(message.config || {})
        const snap = await pollOverview()
        sendResponse({ ok: true, config: next, snapshot: snap })
        return
      }
      if (message?.type === 'REFRESH_SNAPSHOT') {
        const snap = await pollOverview()
        sendResponse({ ok: true, snapshot: snap })
        return
      }
      if (message?.type === 'API_CALL') {
        const data = await apiRequest(message.path, {
          method: message.method || 'GET',
          body: message.body,
        })
        if (message.refreshAfter) {
          await pollOverview()
        }
        sendResponse({ ok: true, data })
        return
      }
      if (message?.type === 'OPEN_SIDE_PANEL') {
        if (message.prompt) {
          await chrome.storage.local.set({
            [STORAGE_PENDING_PROMPT]: {
              id: Date.now(),
              text: String(message.prompt),
              autoSend: Boolean(message.autoSend),
              tabName: message.tabName || 'copilot',
              sourceUrl: sender?.tab?.url || '',
              sourceTitle: sender?.tab?.title || '',
            },
          })
        }
        const winId = sender?.tab?.windowId
        if (winId) {
          await chrome.sidePanel.open({ windowId: winId })
        }
        sendResponse({ ok: true })
        return
      }
      if (message?.type === 'GET_COLLAB_STATE') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
        const origin = originOfUrl(tab?.url)
        const [trustedSites, sharedIds] = await Promise.all([getTrustedSites(), getSharedTabIds()])
        const sharedTabs = await syncSharedTabsWithBackend()
        sendResponse({
          ok: true,
          activeTab: tab ? { tabId: tab.id, title: tab.title || '', url: tab.url || '', origin } : null,
          trusted: Boolean(origin && trustedSites.includes(origin)),
          shared: Boolean(tab?.id && sharedIds.includes(tab.id)),
          trustedSites,
          sharedTabs,
        })
        return
      }
      if (message?.type === 'TOGGLE_SITE_TRUST') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
        const origin = message.origin || originOfUrl(tab?.url)
        const result = await toggleSiteTrust(origin, tab?.title || '')
        sendResponse({ ok: true, ...result })
        return
      }
      if (message?.type === 'TOGGLE_SHARE_TAB') {
        const targetTab = typeof message.tabId === 'number'
          ? await chrome.tabs.get(message.tabId)
          : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
        const result = await toggleShareTab(targetTab)
        sendResponse({ ok: true, ...result })
        return
      }
      if (message?.type === 'GET_ACTIVE_TAB_CONTEXT') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
        if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
          sendResponse({ ok: true, context: { title: tab?.title || '', url: tab?.url || '', selection: '', excerpt: '' } })
          return
        }
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              const selection = (window.getSelection?.()?.toString() || '').replace(/\s+/g, ' ').trim().slice(0, 1600)
              const mainEl = document.querySelector('main, article, [role="main"]') || document.body
              const excerpt = (mainEl?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1800)
              return { selection, excerpt }
            },
          })
          const res = results?.[0]?.result || { selection: '', excerpt: '' }
          sendResponse({
            ok: true,
            context: {
              title: tab.title || '',
              url: tab.url || '',
              selection: res.selection || '',
              excerpt: res.excerpt || '',
            },
          })
        } catch {
          sendResponse({ ok: true, context: { title: tab.title || '', url: tab.url || '', selection: '', excerpt: '' } })
        }
        return
      }
      sendResponse({ ok: false, error: '未知消息类型' })
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })()
  return true
})
