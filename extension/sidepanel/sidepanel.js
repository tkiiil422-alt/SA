/**
 * Ghosyn Chrome 伴侣扩展 Side Panel 逻辑（全 async/await，零 eval，零 inline 事件）：
 * - 实时态势同步 + 跨网页上下文采集（通过 SW + chrome.scripting + tabs 权限）
 * - 支持直接向 Ghosyn SA 助手流式对话（SSE text_delta 逐字输出）
 * - 支持原地审批（SA 高危操作、DAG 闸门、已入库密钥授权、阻塞工单回复、失败工单重试）
 * - 支持多引擎工位实时监控、Steer 改向与极速派单
 */

const state = {
  config: { baseUrl: 'http://localhost:3000', apiKey: '', petEnabled: true, notificationsEnabled: true },
  snapshot: null,
  activeTab: 'copilot',
  pageCtx: { title: '', url: '', selection: '', excerpt: '' },
  collab: { activeTab: null, trusted: false, shared: false, trustedSites: [], sharedTabs: [] },
  messages: [],
  sending: false,
}

const el = {
  statusLine: document.getElementById('sp-status-line'),
  banner: document.getElementById('sp-banner'),
  badgeApprovals: document.getElementById('badge-approvals'),
  badgeFleet: document.getElementById('badge-fleet'),
  chkAttachPage: document.getElementById('chk-attach-page'),
  lblPageCtx: document.getElementById('lbl-page-ctx'),
  copilotFeed: document.getElementById('copilot-feed'),
  copilotForm: document.getElementById('copilot-form'),
  copilotInput: document.getElementById('copilot-input'),
  btnSendChat: document.getElementById('btn-send-chat'),
  btnClearChat: document.getElementById('btn-clear-chat'),
  btnGrabPage: document.getElementById('btn-grab-page'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnOpenWeb: document.getElementById('btn-open-web'),
  collabOrigin: document.getElementById('sp-collab-origin'),
  collabCount: document.getElementById('sp-collab-count'),
  btnToggleSiteTrust: document.getElementById('btn-toggle-site-trust'),
  btnToggleShareTab: document.getElementById('btn-toggle-share-tab'),
  approvalsList: document.getElementById('approvals-list'),
  fleetList: document.getElementById('fleet-list'),
  dispatchForm: document.getElementById('quick-dispatch-form'),
  dispatchRunner: document.getElementById('dispatch-runner'),
  dispatchPrompt: document.getElementById('dispatch-prompt'),
  btnDispatch: document.getElementById('btn-dispatch'),
  setupForm: document.getElementById('setup-form'),
  cfgBaseUrl: document.getElementById('cfg-base-url'),
  cfgApiKey: document.getElementById('cfg-api-key'),
  cfgPetEnabled: document.getElementById('cfg-pet-enabled'),
  cfgNotifyEnabled: document.getElementById('cfg-notify-enabled'),
  btnTestConn: document.getElementById('btn-test-conn'),
  setupResult: document.getElementById('setup-result'),
}

async function sendBg(message) {
  const res = await chrome.runtime.sendMessage(message)
  if (!res?.ok) throw new Error(res?.error || '扩展后台通信失败')
  return res
}

function showBanner(text, isError = false) {
  if (!text) {
    el.banner.classList.add('is-hidden')
    el.banner.textContent = ''
    return
  }
  el.banner.textContent = text
  el.banner.classList.toggle('is-error', isError)
  el.banner.classList.remove('is-hidden')
}

function switchTab(tabName) {
  state.activeTab = tabName
  document.querySelectorAll('.sp-tab').forEach(btn => {
    const active = btn.dataset.tab === tabName
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-selected', String(active))
  })
  for (const name of ['copilot', 'approvals', 'fleet', 'setup']) {
    const panel = document.getElementById(`panel-${name}`)
    panel?.classList.toggle('is-hidden', name !== tabName)
  }
}

function renderStatusHeader() {
  const snap = state.snapshot
  if (!snap) {
    el.statusLine.textContent = '等待连接 Ghosyn 控制台…'
    return
  }
  if (!snap.online) {
    el.statusLine.textContent = `未连接 · ${state.config.baseUrl}`
    showBanner(`无法连接 ${state.config.baseUrl}（${snap.error || '请检查服务或配置 API Key'}），请在「连接」页配置。`, true)
    return
  }
  showBanner('')
  const b = snap.board
  const used = b?.slots?.used ?? 0
  const max = b?.slots?.max ?? 3
  const pending = snap.summary?.pending ?? 0
  const running = snap.summary?.running ?? 0
  el.statusLine.textContent = `在线 · 工位 ${used}/${max} · 待办 ${pending}`

  if (pending > 0) {
    el.badgeApprovals.textContent = pending > 9 ? '9+' : String(pending)
    el.badgeApprovals.classList.remove('is-hidden')
  } else {
    el.badgeApprovals.classList.add('is-hidden')
  }

  if (running > 0) {
    el.badgeFleet.textContent = running > 9 ? '9+' : String(running)
    el.badgeFleet.classList.remove('is-hidden')
  } else {
    el.badgeFleet.classList.add('is-hidden')
  }
}

function renderFeed() {
  el.copilotFeed.textContent = ''
  if (state.messages.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'sp-empty'
    empty.textContent = '已就绪：可携带当前网页上下文直连 Ghosyn SA 助手，或点击上方芯片一键汇总与派单。'
    el.copilotFeed.appendChild(empty)
    return
  }
  for (const msg of state.messages) {
    const div = document.createElement('div')
    div.className = `sp-msg is-${msg.role}${msg.error ? ' is-err' : ''}`
    div.textContent = msg.text
    el.copilotFeed.appendChild(div)
  }
  el.copilotFeed.scrollTop = el.copilotFeed.scrollHeight
}

function makeButton(label, cls, onClick) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `sp-btn ${cls || ''}`.trim()
  btn.textContent = label
  btn.addEventListener('click', onClick)
  return btn
}

function renderApprovals() {
  const container = el.approvalsList
  container.textContent = ''
  const b = state.snapshot?.board
  if (!b) {
    const p = document.createElement('div')
    p.className = 'sp-empty'
    p.textContent = '未连接到 Ghosyn 控制台，请先在「连接」页配置服务地址。'
    container.appendChild(p)
    return
  }

  const actions = b.approvals?.directorActions || []
  const missionNodes = b.approvals?.missionNodes || []
  const secrets = b.approvals?.secretRequests || []
  const needsTickets = (b.open || []).filter(t => t.needsPerson)
  const failedTickets = (b.ended || []).filter(t => t.outcome === 'failed').slice(0, 3)

  const total = actions.length + missionNodes.length + secrets.length + needsTickets.length + failedTickets.length
  if (total === 0) {
    const p = document.createElement('div')
    p.className = 'sp-empty'
    p.textContent = '当前没有任何待审批、阻塞或失败项，全站运行丝滑。'
    container.appendChild(p)
    return
  }

  const runAction = async (path, body, okMsg) => {
    try {
      await sendBg({ type: 'API_CALL', path, method: 'POST', body, refreshAfter: true })
      showBanner(okMsg, false)
      await loadStateFromBg()
    } catch (err) {
      showBanner(`执行失败：${err instanceof Error ? err.message : String(err)}`, true)
    }
  }

  for (const act of actions) {
    const card = document.createElement('div')
    card.className = 'sp-card is-warn'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-warn'
    tag.textContent = 'SA 高危确认'
    const meta = document.createElement('span')
    meta.className = 'sp-meta'
    meta.textContent = act.toolName || ''
    head.append(tag, meta)
    const txt = document.createElement('p')
    txt.className = 'sp-card-text'
    txt.textContent = act.summary || ''
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    acts.append(
      makeButton('批准执行', 'is-primary', () => void runAction(`api/director/actions/${encodeURIComponent(act.id)}/decide`, { decision: 'approve' }, '已批准执行该高危操作')),
      makeButton('拒绝', 'is-danger', () => void runAction(`api/director/actions/${encodeURIComponent(act.id)}/decide`, { decision: 'reject' }, '已拒绝该高危操作')),
    )
    card.append(head, txt, acts)
    container.appendChild(card)
  }

  for (const node of missionNodes) {
    const card = document.createElement('div')
    card.className = 'sp-card is-warn'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-warn'
    tag.textContent = 'DAG 闸门'
    const meta = document.createElement('span')
    meta.className = 'sp-meta sp-ellipsis'
    meta.textContent = node.missionTitle || ''
    head.append(tag, meta)
    const title = document.createElement('p')
    title.className = 'sp-card-title'
    title.textContent = node.nodeTitle || node.nodeKey
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    acts.append(
      makeButton('批准放行', 'is-primary', () => void runAction(
        `api/missions/${encodeURIComponent(node.missionId)}/nodes/${encodeURIComponent(node.nodeKey)}/approve`,
        { actorId: 'chrome-ext', planVersion: node.planVersion, idempotencyKey: `ext:${node.missionId}:${node.nodeKey}:v${node.planVersion}` },
        `已放行节点「${node.nodeTitle}」`,
      )),
    )
    card.append(head, title, acts)
    container.appendChild(card)
  }

  for (const req of secrets) {
    const card = document.createElement('div')
    card.className = 'sp-card is-warn'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-warn'
    tag.textContent = '密钥申请'
    const meta = document.createElement('span')
    meta.className = 'sp-meta'
    meta.textContent = req.name || ''
    head.append(tag, meta)
    const txt = document.createElement('p')
    txt.className = 'sp-card-text'
    txt.textContent = `工单「${req.ticketTitle || ''}」：${req.why || '请求使用密钥'}`
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    if (req.existsInVault) {
      acts.append(
        makeButton('批准授权', 'is-primary', () => void runAction(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'grant' }, `已授权密钥 ${req.name}`)),
      )
    } else {
      acts.append(
        makeButton('去控制台录入', 'is-primary', () => void chrome.tabs.create({ url: `${state.config.baseUrl}/#/secrets` })),
      )
    }
    acts.append(
      makeButton('拒绝', 'is-danger', () => void runAction(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'deny' }, `已拒绝密钥 ${req.name}`)),
    )
    card.append(head, txt, acts)
    container.appendChild(card)
  }

  for (const tk of needsTickets) {
    const card = document.createElement('div')
    card.className = 'sp-card is-warn'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-warn'
    tag.textContent = '阻塞待回复'
    head.appendChild(tag)
    const title = document.createElement('p')
    title.className = 'sp-card-title'
    title.textContent = tk.title
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'sp-input'
    input.placeholder = '输入回复指令并继续执行…'
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    acts.append(
      makeButton('发送回复', 'is-primary', () => {
        const text = input.value.trim()
        if (!text) return
        void runAction(`api/tickets/${encodeURIComponent(tk.id)}/reply`, { text }, '已回复并恢复任务执行')
      }),
    )
    card.append(head, title)
    if (tk.question) {
      const q = document.createElement('p')
      q.className = 'sp-card-text'
      q.textContent = tk.question
      card.appendChild(q)
    }
    card.append(input, acts)
    container.appendChild(card)
  }

  for (const tk of failedTickets) {
    const card = document.createElement('div')
    card.className = 'sp-card is-bad'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-bad'
    tag.textContent = '执行失败'
    head.appendChild(tag)
    const title = document.createElement('p')
    title.className = 'sp-card-title'
    title.textContent = tk.title
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    acts.append(
      makeButton('一键重试', 'is-primary', () => void runAction(`api/tickets/${encodeURIComponent(tk.id)}/retry`, {}, `已重跑「${tk.title}」`)),
      makeButton('打开工作台', '', () => void chrome.tabs.create({ url: `${state.config.baseUrl}/#/workbench/${encodeURIComponent(tk.id)}` })),
    )
    card.append(head, title, acts)
    container.appendChild(card)
  }
}

function renderFleet() {
  const container = el.fleetList
  container.textContent = ''
  const b = state.snapshot?.board
  const activeTickets = (b?.open || []).filter(t => !t.needsPerson)
  if (!b) {
    const p = document.createElement('div')
    p.className = 'sp-empty'
    p.textContent = '连接控制台后可实时监控所有多引擎工位。'
    container.appendChild(p)
    return
  }
  if (activeTickets.length === 0) {
    const p = document.createElement('div')
    p.className = 'sp-empty'
    p.textContent = `当前无活跃工位（槽位 ${b.slots?.used ?? 0}/${b.slots?.max ?? 3} 空闲），可直接用上方表单极速派单。`
    container.appendChild(p)
    return
  }
  for (const tk of activeTickets) {
    const card = document.createElement('div')
    card.className = 'sp-card'
    const head = document.createElement('div')
    head.className = 'sp-card-head'
    const tag = document.createElement('span')
    tag.className = 'sp-tag is-accent'
    tag.textContent = tk.runnerId || tk.runner || 'AI 工位'
    const cost = document.createElement('span')
    cost.className = 'sp-meta'
    cost.textContent = `$${Number(tk.costUsd || 0).toFixed(2)}`
    head.append(tag, cost)
    const title = document.createElement('p')
    title.className = 'sp-card-title'
    title.textContent = tk.title
    const steerInput = document.createElement('input')
    steerInput.type = 'text'
    steerInput.className = 'sp-input'
    steerInput.placeholder = '输入实时改向（Steer）纠偏指令…'
    const acts = document.createElement('div')
    acts.className = 'sp-acts'
    acts.append(
      makeButton('实时改向', 'is-primary', async () => {
        const text = steerInput.value.trim()
        if (!text) return
        try {
          await sendBg({
            type: 'API_CALL',
            path: `api/workbench/tickets/${encodeURIComponent(tk.id)}/steer`,
            method: 'POST',
            body: { text, mode: 'steer' },
            refreshAfter: true,
          })
          steerInput.value = ''
          showBanner('实时改向指令已注入工作台', false)
        } catch (err) {
          showBanner(`改向失败：${err instanceof Error ? err.message : String(err)}`, true)
        }
      }),
      makeButton('打开工作台', '', () => void chrome.tabs.create({ url: `${state.config.baseUrl}/#/workbench/${encodeURIComponent(tk.id)}` })),
    )
    card.append(head, title, steerInput, acts)
    container.appendChild(card)
  }
}

async function refreshActiveTabContext() {
  try {
    const res = await sendBg({ type: 'GET_ACTIVE_TAB_CONTEXT' })
    state.pageCtx = res.context || { title: '', url: '', selection: '', excerpt: '' }
    const label = state.pageCtx.selection
      ? `附带选中文本（${state.pageCtx.selection.length}字）· ${state.pageCtx.title || '当前页'}`
      : state.pageCtx.title
        ? `附带当前页：${state.pageCtx.title}`
        : '附带当前网页上下文'
    el.lblPageCtx.textContent = label
  } catch {
    el.lblPageCtx.textContent = '附带当前网页上下文'
  }
}

async function sendCopilotMessage(rawText) {
  const clean = String(rawText || '').trim()
  if (!clean || state.sending) return
  state.sending = true
  el.btnSendChat.disabled = true
  el.btnSendChat.textContent = '思考中…'
  el.copilotInput.value = ''

  state.messages.push({ role: 'user', text: clean })
  const assistantMsg = { role: 'assistant', text: '正在连接 SA 助手流式推理…', error: false }
  state.messages.push(assistantMsg)
  renderFeed()

  let payloadText = clean
  if (el.chkAttachPage.checked && state.pageCtx.url && !clean.startsWith('/')) {
    const snippet = state.pageCtx.selection
      ? `【网页选中内容】\n${state.pageCtx.selection}`
      : state.pageCtx.excerpt
        ? `【网页正文摘录】\n${state.pageCtx.excerpt.slice(0, 1200)}`
        : ''
    payloadText = `[浏览器伴侣上下文] 标题：${state.pageCtx.title} | URL：${state.pageCtx.url}\n${snippet ? `${snippet}\n` : ''}\n主人指令：${clean}`
  }

  try {
    const headers = {
      'content-type': 'application/json',
      Accept: 'text/event-stream',
      'x-sa-request': '1',
    }
    if (state.config.apiKey) {
      headers.Authorization = `Bearer ${state.config.apiKey}`
    }
    const resp = await fetch(`${state.config.baseUrl}/api/director/chat/stream`, {
      method: 'POST',
      headers,
      credentials: state.config.apiKey ? 'omit' : 'include',
      body: JSON.stringify({
        text: payloadText,
        channel: 'web',
        userId: 'chrome-ext',
        context: {
          pageRoute: 'chrome-extension',
          pageLabel: state.pageCtx.title || 'Chrome 侧边栏伴侣',
        },
      }),
    })
    if (!resp.ok || !resp.body) {
      let msg = `请求失败 (${resp.status})`
      try {
        const j = await resp.json()
        if (j?.message) msg = j.message
      } catch { /* ignore */ }
      throw new Error(msg)
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let streamed = ''
    let finalReply = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const chunks = buf.split(/\r?\n\r?\n/)
      buf = chunks.pop() || ''
      for (const chunk of chunks) {
        const line = chunk.split(/\r?\n/).find(l => l.startsWith('data:'))
        if (!line) continue
        try {
          const ev = JSON.parse(line.slice(5).trim())
          if (ev.type === 'text_delta' && ev.delta) {
            streamed += ev.delta
            assistantMsg.text = streamed
            renderFeed()
          } else if (ev.type === 'tool_start') {
            if (!streamed) {
              assistantMsg.text = `正在调用工具：${ev.summary || ev.name || '处理中'}…`
              renderFeed()
            }
          } else if (ev.type === 'done') {
            finalReply = typeof ev.result?.reply === 'string' ? ev.result.reply : streamed
          } else if (ev.type === 'error') {
            throw new Error(ev.message || '推理中断')
          }
        } catch (parseErr) {
          if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input') {
            if (parseErr.message.includes('推理')) throw parseErr
          }
        }
      }
    }
    assistantMsg.text = finalReply || streamed || '已完成处理。'
    renderFeed()
  } catch (err) {
    assistantMsg.error = true
    assistantMsg.text = `调用失败：${err instanceof Error ? err.message : String(err)}`
    renderFeed()
  } finally {
    state.sending = false
    el.btnSendChat.disabled = false
    el.btnSendChat.textContent = '发送给 SA'
  }
}

async function consumePendingPrompt(pending) {
  if (!pending?.text) return
  await sendBg({ type: 'CONSUME_PENDING_PROMPT' })
  if (pending.tabName) switchTab(pending.tabName)
  if (pending.autoSend) {
    await sendCopilotMessage(pending.text)
  } else {
    el.copilotInput.value = pending.text
    el.copilotInput.focus()
  }
}

async function loadStateFromBg(forceRefresh = false) {
  try {
    if (forceRefresh) {
      await sendBg({ type: 'REFRESH_SNAPSHOT' })
    }
    const res = await sendBg({ type: 'GET_STATE' })
    state.config = res.config || state.config
    state.snapshot = res.snapshot || null

    el.cfgBaseUrl.value = state.config.baseUrl || 'http://localhost:3000'
    el.cfgApiKey.value = state.config.apiKey || ''
    el.cfgPetEnabled.checked = state.config.petEnabled !== false
    el.cfgNotifyEnabled.checked = state.config.notificationsEnabled !== false

    renderStatusHeader()
    renderApprovals()
    renderFleet()
    renderFeed()

    if (res.pendingPrompt) {
      await consumePendingPrompt(res.pendingPrompt)
    }
  } catch (err) {
    showBanner(`初始化失败：${err instanceof Error ? err.message : String(err)}`, true)
  }
}

function bindEvents() {
  document.querySelectorAll('.sp-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab || 'copilot'))
  })

  el.btnRefresh.addEventListener('click', () => {
    void loadStateFromBg(true)
    void refreshActiveTabContext()
    void refreshCollabState()
  })

  el.btnToggleSiteTrust?.addEventListener('click', async () => {
    try {
      const res = await sendBg({ type: 'TOGGLE_SITE_TRUST' })
      await refreshCollabState()
      showBanner(res.trusted ? `已按站点放行 ${res.origin}` : `已撤销站点放行 ${res.origin}`, false)
    } catch (err) {
      showBanner(`站点放行失败：${err instanceof Error ? err.message : String(err)}`, true)
    }
  })

  el.btnToggleShareTab?.addEventListener('click', async () => {
    try {
      const res = await sendBg({ type: 'TOGGLE_SHARE_TAB' })
      await refreshCollabState()
      showBanner(res.shared ? '当前标签页已加入「Ghosyn 协同」高亮共享组' : '已移出共享标签组', false)
    } catch (err) {
      showBanner(`共享标签操作失败：${err instanceof Error ? err.message : String(err)}`, true)
    }
  })

  el.btnOpenWeb.addEventListener('click', () => {
    void chrome.tabs.create({ url: `${state.config.baseUrl}/#/director` })
  })

  el.btnGrabPage.addEventListener('click', async () => {
    await refreshActiveTabContext()
    showBanner(`已捕获当前网页：${state.pageCtx.title || state.pageCtx.url || '完成'}`, false)
  })

  el.btnClearChat.addEventListener('click', () => {
    state.messages = []
    renderFeed()
  })

  el.copilotForm.addEventListener('submit', e => {
    e.preventDefault()
    void sendCopilotMessage(el.copilotInput.value)
  })

  el.copilotInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void sendCopilotMessage(el.copilotInput.value)
    }
  })

  document.querySelectorAll('.sp-chip').forEach(chip => {
    chip.addEventListener('click', async () => {
      const action = chip.dataset.quick || ''
      if (action === 'summarize-page') {
        await refreshActiveTabContext()
        el.chkAttachPage.checked = true
        void sendCopilotMessage('请精炼总结当前网页的核心内容、关键风险点与可执行行动项。')
      } else if (action === 'dispatch-page') {
        await refreshActiveTabContext()
        switchTab('fleet')
        el.dispatchPrompt.value = `分析并处理网页「${state.pageCtx.title || '当前页'}」(${state.pageCtx.url}) 中的问题：${state.pageCtx.selection || ''}`
        el.dispatchPrompt.focus()
      } else {
        void sendCopilotMessage(action)
      }
    })
  })

  el.dispatchForm.addEventListener('submit', async e => {
    e.preventDefault()
    const prompt = el.dispatchPrompt.value.trim()
    if (!prompt) return
    el.btnDispatch.disabled = true
    try {
      const res = await sendBg({
        type: 'API_CALL',
        path: 'api/tickets',
        method: 'POST',
        body: {
          title: prompt.slice(0, 42),
          prompt,
          runnerId: el.dispatchRunner.value,
        },
        refreshAfter: true,
      })
      const tid = res?.data?.ticket?.id || res?.data?.id
      el.dispatchPrompt.value = ''
      showBanner(tid ? `工单 #${tid.slice(-6)} 已创建并开始执行` : '工单已创建', false)
      await loadStateFromBg()
    } catch (err) {
      showBanner(`派单失败：${err instanceof Error ? err.message : String(err)}`, true)
    } finally {
      el.btnDispatch.disabled = false
    }
  })

  el.setupForm.addEventListener('submit', async e => {
    e.preventDefault()
    el.setupResult.textContent = '正在保存并测试连通…'
    try {
      const res = await sendBg({
        type: 'SAVE_CONFIG',
        config: {
          baseUrl: el.cfgBaseUrl.value.trim(),
          apiKey: el.cfgApiKey.value.trim(),
          petEnabled: el.cfgPetEnabled.checked,
          notificationsEnabled: el.cfgNotifyEnabled.checked,
        },
      })
      state.config = res.config
      state.snapshot = res.snapshot
      renderStatusHeader()
      renderApprovals()
      renderFleet()
      el.setupResult.textContent = res.snapshot?.online
        ? '连接成功，实时态势与伴侣宠物已同步。'
        : `已保存配置，但暂未连上：${res.snapshot?.error || '请检查地址、服务与 API Key'}`
    } catch (err) {
      el.setupResult.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`
    }
  })

  el.btnTestConn.addEventListener('click', async () => {
    el.setupResult.textContent = '正在探测 /api/me …'
    try {
      const res = await sendBg({ type: 'API_CALL', path: 'api/me', method: 'GET' })
      el.setupResult.textContent = res?.data?.authenticated ? '鉴权通过，连接完全正常。' : '连通但尚未通过鉴权。'
    } catch (err) {
      el.setupResult.textContent = `连通测试失败：${err instanceof Error ? err.message : String(err)}`
    }
  })

  // 监听来自右键菜单 / 网页宠物写入的即时待发送提示词与快照更新
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    if (changes.ghosynPendingPrompt?.newValue) {
      void consumePendingPrompt(changes.ghosynPendingPrompt.newValue)
    }
    if (changes.ghosynLastSnapshot?.newValue) {
      state.snapshot = changes.ghosynLastSnapshot.newValue
      renderStatusHeader()
      renderApprovals()
      renderFleet()
    }
  })
}

function renderCollabBar() {
  if (!el.collabOrigin || !el.collabCount || !el.btnToggleSiteTrust || !el.btnToggleShareTab) return
  const origin = state.collab.activeTab?.origin || ''
  el.collabOrigin.textContent = origin ? origin.replace(/^https?:\/\//, '') : '非网页标签'
  el.collabCount.textContent = `${state.collab.sharedTabs.length} 个共享标签`
  el.btnToggleSiteTrust.disabled = !origin
  el.btnToggleSiteTrust.textContent = state.collab.trusted ? '✓ 已放行此站' : '一键放行此站'
  el.btnToggleSiteTrust.classList.toggle('is-trusted', Boolean(state.collab.trusted))
  el.btnToggleShareTab.disabled = !origin
  el.btnToggleShareTab.textContent = state.collab.shared ? '● 共享组高亮中' : '加入共享标签组'
  el.btnToggleShareTab.classList.toggle('is-shared', Boolean(state.collab.shared))
}

async function refreshCollabState() {
  try {
    const res = await sendBg({ type: 'GET_COLLAB_STATE' })
    state.collab = {
      activeTab: res.activeTab || null,
      trusted: Boolean(res.trusted),
      shared: Boolean(res.shared),
      trustedSites: Array.isArray(res.trustedSites) ? res.trustedSites : [],
      sharedTabs: Array.isArray(res.sharedTabs) ? res.sharedTabs : [],
    }
    renderCollabBar()
  } catch { /* ignore */ }
}

async function boot() {
  bindEvents()
  await Promise.all([loadStateFromBg(true), refreshActiveTabContext(), refreshCollabState()])
}

void boot()
