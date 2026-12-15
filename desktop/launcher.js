/**
 * Ghosyn Tauri 2 轻量桌面托盘壳前端引导脚本。
 */
(() => {
  const invoke = window.__TAURI__?.core?.invoke
  const urlInput = document.getElementById('daemon-url')
  const statusEl = document.getElementById('conn-status')
  const dirListEl = document.getElementById('dir-list')
  const btnOpen = document.getElementById('btn-open-console')
  const btnSave = document.getElementById('btn-save-url')
  const btnAddDir = document.getElementById('btn-add-dir')

  async function renderDirs(dirs) {
    dirListEl.textContent = ''
    if (!dirs || dirs.length === 0) {
      const li = document.createElement('li')
      li.textContent = '尚未授权任何本地目录，点击右上角按钮添加。'
      dirListEl.appendChild(li)
      return
    }
    for (const dir of dirs) {
      const li = document.createElement('li')
      const code = document.createElement('code')
      code.textContent = dir
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'danger'
      btn.textContent = '撤销授权'
      btn.addEventListener('click', async () => {
        if (!invoke) return
        const next = await invoke('revoke_authorized_dir', { path: dir })
        await renderDirs(next)
      })
      li.append(code, btn)
      dirListEl.appendChild(li)
    }
  }

  async function probe(baseUrl) {
    statusEl.textContent = `正在探测 ${baseUrl}/api/health …`
    try {
      const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health`)
      statusEl.textContent = resp.ok ? `已连接本机服务：${baseUrl}` : `服务响应异常：HTTP ${resp.status}`
    } catch {
      statusEl.textContent = `暂未连接到 ${baseUrl}，请确认 superagentd 守护进程已启动。`
    }
  }

  btnOpen.addEventListener('click', () => {
    const target = (urlInput.value || 'http://127.0.0.1:3000').trim().replace(/\/+$/, '')
    window.location.href = `${target}/#/director`
  })

  btnSave.addEventListener('click', async () => {
    const target = (urlInput.value || '').trim().replace(/\/+$/, '')
    if (!target) return
    if (invoke) await invoke('save_daemon_url', { url: target })
    await probe(target)
  })

  btnAddDir.addEventListener('click', async () => {
    if (!invoke) {
      statusEl.textContent = '原生目录授权需在 Tauri 桌面壳环境中运行。'
      return
    }
    const next = await invoke('authorize_directory')
    await renderDirs(next)
  })

  async function boot() {
    if (invoke) {
      const cfg = await invoke('get_desktop_config')
      if (cfg?.daemon_url) urlInput.value = cfg.daemon_url
      await renderDirs(cfg?.authorized_dirs || [])
    } else {
      await renderDirs([])
    }
    await probe(urlInput.value)
  }

  void boot()
})()
