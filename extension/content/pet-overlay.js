/**
 * Ghosyn 全网页悬浮宠物伴侣 Content Script（Shadow DOM 强隔离 + 零阻塞主线程）：
 * - 若当前页本身已是 Ghosyn Web 控制台（存在 `[data-testid="ghosyn-pet"]`），自动静默让位避免双宠重叠；
 * - 硬件合成层 `translate3d` 自由拖拽 + 视口钳制 + 边缘磁吸；
 * - 实时同步待审批/告警/运行中角标，单击呼出 Chrome Side Panel；
 * - 任意网页划词自动浮现「问 Ghosyn」微型快捷气泡，一键携带页面上下文送入 SA 助手；
 * - 接收右键菜单 / 快捷键的视觉 Toast 确认反馈。
 */
(() => {
  if (window.__GHOSYN_EXT_OVERLAY_BOOTED__) return
  window.__GHOSYN_EXT_OVERLAY_BOOTED__ = true

  const HOST_ID = 'ghosyn-ext-pet-host'
  const POS_KEY = 'ghosyn.ext.pet.pos.v1'

  let hostEl = null
  let shadow = null
  let petWrap = null
  let orbBtn = null
  let badgeEl = null
  let toastEl = null
  let selBarEl = null
  let collabBarEl = null
  let collabFrameEl = null
  let toastTimer = null
  let enabled = true
  let pos = { x: Math.max(12, window.innerWidth - 68), y: Math.max(12, window.innerHeight - 84) }
  let selectedText = ''

  function isGhosynWebConsole() {
    return Boolean(document.querySelector('[data-testid="ghosyn-pet"]'))
  }

  function clampPos(x, y) {
    const maxX = Math.max(12, window.innerWidth - 58)
    const maxY = Math.max(12, window.innerHeight - 58)
    return {
      x: Math.round(Math.min(Math.max(12, x), maxX)),
      y: Math.round(Math.min(Math.max(12, y), maxY)),
    }
  }

  function applyTransform() {
    if (!petWrap) return
    requestAnimationFrame(() => {
      if (petWrap) {
        petWrap.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`
      }
    })
  }

  function loadPos() {
    try {
      const raw = localStorage.getItem(POS_KEY)
      if (raw) {
        const p = JSON.parse(raw)
        if (typeof p.x === 'number' && typeof p.y === 'number') {
          pos = clampPos(p.x, p.y)
        }
      }
    } catch { /* ignore */ }
  }

  function savePos() {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(pos))
    } catch { /* ignore */ }
  }

  function showToast(text, tone = 'info') {
    ensureShadow()
    if (!toastEl) return
    requestAnimationFrame(() => {
      toastEl.textContent = text
      toastEl.dataset.tone = tone
      toastEl.classList.add('is-show')
    })
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastEl?.classList.remove('is-show')
    }, 3200)
  }

  function updateSnapshot(snapshot) {
    if (!orbBtn || !badgeEl) return
    const s = snapshot?.summary
    requestAnimationFrame(() => {
      orbBtn.dataset.state = s?.state || 'idle'
      if (s?.hardAlert) {
        badgeEl.textContent = '!'
        badgeEl.dataset.tone = 'bad'
        badgeEl.hidden = false
      } else if ((s?.pending || 0) > 0) {
        badgeEl.textContent = s.pending > 9 ? '9+' : String(s.pending)
        badgeEl.dataset.tone = 'warn'
        badgeEl.hidden = false
      } else if ((s?.running || 0) > 0) {
        badgeEl.textContent = s.running > 9 ? '9+' : String(s.running)
        badgeEl.dataset.tone = 'run'
        badgeEl.hidden = false
      } else {
        badgeEl.hidden = true
      }
    })
  }

  function ensureShadow() {
    if (hostEl && document.contains(hostEl)) return
    hostEl = document.createElement('div')
    hostEl.id = HOST_ID
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;'
    shadow = hostEl.attachShadow({ mode: 'open' })

    const style = document.createElement('style')
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif; }
      .wrap {
        position: fixed; left: 0; top: 0; pointer-events: auto;
        will-change: transform; touch-action: none; user-select: none;
      }
      .wrap.is-hidden { display: none; }
      .orb {
        position: relative; width: 48px; height: 48px; padding: 0; border-radius: 50%;
        border: 1.5px solid rgba(76, 141, 255, 0.55);
        background: rgba(24, 28, 36, 0.9);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.34);
        display: inline-flex; align-items: center; justify-content: center;
        cursor: grab; transition: transform .16s ease, border-color .16s ease;
        backdrop-filter: blur(8px);
      }
      .orb:hover { transform: scale(1.08); border-color: #6ba2ff; }
      .orb[data-state="alert"] { border-color: #eb5757; box-shadow: 0 0 0 3px rgba(235, 87, 87, 0.28), 0 8px 22px rgba(0, 0, 0, 0.35); }
      .orb[data-state="needs_person"] { border-color: #e6a23c; box-shadow: 0 0 0 3px rgba(230, 162, 60, 0.24), 0 8px 22px rgba(0, 0, 0, 0.35); }
      .orb[data-state="running"], .orb[data-state="multi_running"] { border-color: #2ac27e; }
      .badge {
        position: absolute; top: -4px; right: -4px; min-width: 18px; height: 18px;
        padding: 0 4px; border-radius: 99px; font: 700 10px/18px ui-monospace, monospace;
        text-align: center; border: 2px solid #111317; color: #fff; background: #4c8dff;
      }
      .badge[data-tone="warn"] { background: #e6a23c; color: #111; }
      .badge[data-tone="bad"] { background: #eb5757; color: #fff; }
      .badge[data-tone="run"] { background: #2ac27e; color: #06150f; }
      .toast {
        position: fixed; right: 18px; bottom: 78px; max-width: 300px;
        padding: 8px 13px; border-radius: 10px; font-size: 12.5px; font-weight: 560;
        color: #edf0f5; background: rgba(25, 29, 36, 0.96);
        border: 1px solid rgba(76, 141, 255, 0.42);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38);
        opacity: 0; transform: translateY(6px); pointer-events: none;
        transition: opacity .18s ease, transform .18s ease;
      }
      .toast.is-show { opacity: 1; transform: translateY(0); }
      .toast[data-tone="error"] { border-color: rgba(235, 87, 87, 0.65); color: #ffb4b4; }
      .toast[data-tone="success"] { border-color: rgba(42, 194, 126, 0.6); }
      .selbar {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 4px;
        padding: 4px; border-radius: 999px; background: rgba(24, 28, 36, 0.96);
        border: 1px solid rgba(76, 141, 255, 0.5); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
        transform: translateX(-50%);
      }
      .selbar.is-show { display: inline-flex; }
      .selbtn {
        height: 24px; padding: 0 9px; border: 0; border-radius: 999px; cursor: pointer;
        font-size: 11.5px; font-weight: 600; color: #fff; background: #4c8dff;
      }
      .selbtn:hover { background: #6ba2ff; }
      .collab-frame {
        position: fixed; inset: 0; pointer-events: none; display: none;
        box-shadow: inset 0 0 0 3px rgba(6, 182, 212, 0.85), inset 0 0 18px rgba(6, 182, 212, 0.28);
      }
      .collab-frame.is-active { display: block; }
      .collab-pill {
        position: fixed; top: 10px; right: 16px; pointer-events: auto; display: none; align-items: center; gap: 8px;
        padding: 5px 11px; border-radius: 999px; font-size: 11.5px; font-weight: 650;
        color: #ecfeff; background: rgba(8, 51, 68, 0.92); border: 1px solid rgba(34, 211, 238, 0.72);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.32); backdrop-filter: blur(8px);
      }
      .collab-pill.is-active { display: inline-flex; }
      .collab-dot { width: 7px; height: 7px; border-radius: 50%; background: #22d3ee; box-shadow: 0 0 8px #22d3ee; }
      .collab-exit {
        border: 0; border-radius: 999px; padding: 2px 8px; font-size: 11px; font-weight: 600;
        color: #083344; background: #67e8f9; cursor: pointer;
      }
    `

    petWrap = document.createElement('div')
    petWrap.className = 'wrap'

    orbBtn = document.createElement('button')
    orbBtn.type = 'button'
    orbBtn.className = 'orb'
    orbBtn.title = 'Ghosyn 随身伴侣 · 单击展开侧边栏 · 拖拽自由移动'
    orbBtn.setAttribute('aria-label', '打开 Ghosyn 侧边栏')

    const svgNS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(svgNS, 'svg')
    svg.setAttribute('viewBox', '0 0 56 56')
    svg.setAttribute('width', '34')
    svg.setAttribute('height', '34')
    svg.setAttribute('fill', 'none')
    const torso = document.createElementNS(svgNS, 'path')
    torso.setAttribute('d', 'M14 27 C14 16.8 20.2 11.5 28 11.5 C35.8 11.5 42 16.8 42 27 V43.2 C42 44.6 40.4 45.2 39.4 44.2 L36.6 41.6 C35.8 40.8 34.4 40.8 33.6 41.6 L30.8 44.4 C30 45.2 28.7 45.2 28 44.4 C27.3 45.2 26 45.2 25.2 44.4 L22.4 41.6 C21.6 40.8 20.2 40.8 19.4 41.6 L16.6 44.2 C15.6 45.2 14 44.6 14 43.2 Z')
    torso.setAttribute('fill', '#f4f8ff')
    const ant = document.createElementNS(svgNS, 'circle')
    ant.setAttribute('cx', '28')
    ant.setAttribute('cy', '6.5')
    ant.setAttribute('r', '2.8')
    ant.setAttribute('fill', '#6ba2ff')
    const eyeL = document.createElementNS(svgNS, 'ellipse')
    eyeL.setAttribute('cx', '22')
    eyeL.setAttribute('cy', '27.5')
    eyeL.setAttribute('rx', '2.7')
    eyeL.setAttribute('ry', '3.3')
    eyeL.setAttribute('fill', '#141824')
    const eyeR = document.createElementNS(svgNS, 'ellipse')
    eyeR.setAttribute('cx', '34')
    eyeR.setAttribute('cy', '27.5')
    eyeR.setAttribute('rx', '2.7')
    eyeR.setAttribute('ry', '3.3')
    eyeR.setAttribute('fill', '#141824')
    svg.append(ant, torso, eyeL, eyeR)

    badgeEl = document.createElement('span')
    badgeEl.className = 'badge'
    badgeEl.hidden = true

    orbBtn.append(svg, badgeEl)
    petWrap.appendChild(orbBtn)

    toastEl = document.createElement('div')
    toastEl.className = 'toast'
    toastEl.setAttribute('role', 'status')

    selBarEl = document.createElement('div')
    selBarEl.className = 'selbar'
    const askSelBtn = document.createElement('button')
    askSelBtn.type = 'button'
    askSelBtn.className = 'selbtn'
    askSelBtn.textContent = '问 Ghosyn'
    askSelBtn.addEventListener('click', async () => {
      const snippet = selectedText
      selBarEl.classList.remove('is-show')
      if (!snippet) return
      try {
        await chrome.runtime.sendMessage({
          type: 'OPEN_SIDE_PANEL',
          tabName: 'copilot',
          prompt: `来源网页：${document.title} (${location.href})\n请分析这段选中内容：\n\n${snippet}`,
          autoSend: false,
        })
      } catch { /* ignore */ }
    })
    selBarEl.appendChild(askSelBtn)

    collabFrameEl = document.createElement('div')
    collabFrameEl.className = 'collab-frame'

    collabBarEl = document.createElement('div')
    collabBarEl.className = 'collab-pill'
    const dot = document.createElement('span')
    dot.className = 'collab-dot'
    const label = document.createElement('span')
    label.textContent = 'Ghosyn 共享标签协同中'
    const exitBtn = document.createElement('button')
    exitBtn.type = 'button'
    exitBtn.className = 'collab-exit'
    exitBtn.textContent = '退出共享'
    exitBtn.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ type: 'TOGGLE_SHARE_TAB' })
      } catch { /* ignore */ }
    })
    collabBarEl.append(dot, label, exitBtn)

    shadow.append(style, collabFrameEl, collabBarEl, petWrap, toastEl, selBarEl)
    document.documentElement.appendChild(hostEl)

    // 硬件合成拖拽 + 单击打开侧边栏
    let drag = null
    orbBtn.addEventListener('pointerdown', e => {
      if (e.button !== 0) return
      drag = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false }
      const onMove = ev => {
        if (!drag) return
        const dx = ev.clientX - drag.sx
        const dy = ev.clientY - drag.sy
        if (!drag.moved && Math.hypot(dx, dy) >= 5) drag.moved = true
        if (drag.moved) {
          pos = clampPos(drag.ox + dx, drag.oy + dy)
          applyTransform()
        }
      }
      const onUp = async () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        const cur = drag
        drag = null
        if (!cur) return
        if (cur.moved) {
          savePos()
        } else {
          try {
            await chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL', tabName: 'copilot' })
          } catch { /* ignore */ }
        }
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    })

    window.addEventListener('resize', () => {
      pos = clampPos(pos.x, pos.y)
      applyTransform()
    }, { passive: true })

    // 划词微型「问 Ghosyn」浮条
    document.addEventListener('mouseup', () => {
      if (!enabled || isGhosynWebConsole()) return
      setTimeout(() => {
        const sel = window.getSelection?.()
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          selBarEl.classList.remove('is-show')
          return
        }
        const active = document.activeElement
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return
        const txt = sel.toString().replace(/\s+/g, ' ').trim()
        if (txt.length < 8 || txt.length > 1500) {
          selBarEl.classList.remove('is-show')
          return
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect()
        if (rect.width <= 0 && rect.height <= 0) return
        selectedText = txt
        const x = Math.min(Math.max(rect.left + rect.width / 2, 70), window.innerWidth - 70)
        const y = rect.top > 48 ? rect.top - 36 : Math.min(window.innerHeight - 40, rect.bottom + 8)
        requestAnimationFrame(() => {
          selBarEl.style.left = `${Math.round(x)}px`
          selBarEl.style.top = `${Math.round(y)}px`
          selBarEl.classList.add('is-show')
        })
      }, 40)
    }, { passive: true })

    document.addEventListener('pointerdown', e => {
      if (e.target !== hostEl) selBarEl?.classList.remove('is-show')
    }, { passive: true })
  }

  function applyVisibility() {
    if (!petWrap) return
    const hide = !enabled || isGhosynWebConsole()
    petWrap.classList.toggle('is-hidden', hide)
  }

  async function init() {
    if (isGhosynWebConsole()) return
    loadPos()
    ensureShadow()
    applyTransform()
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' })
      if (res?.ok) {
        enabled = res.config?.petEnabled !== false
        applyVisibility()
        if (res.snapshot) updateSnapshot(res.snapshot)
      }
    } catch { /* ignore */ }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'GHOSYN_TOAST' && msg.text) {
      showToast(msg.text, msg.tone || 'info')
      sendResponse({ ok: true })
    } else if (msg?.type === 'GHOSYN_SNAPSHOT' && msg.snapshot) {
      if (!isGhosynWebConsole()) {
        ensureShadow()
        updateSnapshot(msg.snapshot)
      }
      sendResponse({ ok: true })
    } else if (msg?.type === 'GHOSYN_PET_VISIBILITY') {
      enabled = Boolean(msg.enabled)
      ensureShadow()
      applyVisibility()
      sendResponse({ ok: true })
    } else if (msg?.type === 'GHOSYN_COLLAB_HIGHLIGHT') {
      if (!isGhosynWebConsole()) {
        ensureShadow()
        const active = Boolean(msg.shared)
        requestAnimationFrame(() => {
          collabFrameEl?.classList.toggle('is-active', active)
          collabBarEl?.classList.toggle('is-active', active)
        })
      }
      sendResponse({ ok: true })
    }
    return false
  })

  void init()
})()
