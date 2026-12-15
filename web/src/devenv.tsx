import { useEffect, useState } from 'react'
import { post } from './api'
import { piLauncherLabel } from './pi-launcher'
import { usePoll, ago } from './hooks'
import { toast, useAction, Empty, confirmAction, bytes, Loading } from './ui'

const FEATURE_WORD: Record<string, [string, string]> = {
  browser: ['浏览器测试', 'Playwright + Chromium，约 600 MB'],
  dbserver: ['测试用数据库', 'PostgreSQL 和 Redis 服务端，在容器里以普通用户运行'],
  go: ['Go', '官方最新稳定版'],
  java: ['Java', 'OpenJDK + Maven'],
}

function formatFeatures(features?: string[]): string {
  return (features || []).map(f => FEATURE_WORD[f]?.[0] || f).join('、') || '—'
}

interface SharedBucket {
  id: string
  label: string
  desc: string
  bytes: number
  files: number
  exists: boolean
}

interface SharedBrowserInfo {
  available: boolean
  browsersPath: string
  chromiumPath?: string
  playwrightCliPath?: string
  playwrightModuleDir?: string
  containerHasBrowser?: boolean
}

interface SharedEnvInfo {
  enabled: boolean
  mirrorsEnabled: boolean
  cacheDir: string
  toolsDir: string
  totalCacheBytes: number
  totalToolsBytes: number
  buckets: SharedBucket[]
  tools: string[]
  sdks?: string[]
  venvs?: string[]
  browser?: SharedBrowserInfo
}

interface HostToolStatusInfo {
  name: string
  label: string
  category: string
  available: boolean
  path?: string
}

interface HostToolchainInfo {
  sshDirExists: boolean
  sshConfigExists: boolean
  sshDirSecure: boolean
  gitGithubProxy?: string
  tools: HostToolStatusInfo[]
}

/* ---------- 开发环境：执行者容器里预装的工具链与跨任务共享缓存 ---------- */
export function DevEnv() {
  const [readBackup, setReadBackup] = useState(false)
  const s = usePoll<any>(readBackup ? 'api/devenv/status?includePiContainer=1' : 'api/devenv/status', 5000)
  const { busy, run } = useAction()
  const d = s.d
  const hostPi = d?.piLauncherMode === 'host'
  const showImages = !hostPi || readBackup
  const job = d?.job
  const building = job?.state === 'running'
  const shared: SharedEnvInfo | undefined = d?.shared
  const hostTools: HostToolchainInfo | undefined = d?.hostTools
  const [packages, setPackages] = useState('')
  const [features, setFeatures] = useState<string[]>([])
  const [mirrors, setMirrors] = useState(true)
  const [seededFrom, setSeededFrom] = useState<string>('')
  const [seeded, setSeeded] = useState(false)

  useEffect(() => {
    if (d && showImages && !seeded) {
      if (d.base) {
        setPackages((d.packages || []).join(' '))
        setFeatures(d.features || [])
      } else if (d.recommendedDev) {
        setPackages((d.recommendedDev.packages || []).join(' '))
        setFeatures(d.recommendedDev.features || [])
        setSeededFrom(d.recommendedDev.tag || '')
      }
      setSeeded(true)
    }
  }, [d, seeded, showImages])

  const toggle = (f: string) => setFeatures(x => x.includes(f) ? x.filter(y => y !== f) : [...x, f])

  const build = async () => {
    if (!await confirmAction('构建新的开发环境？需要几分钟到十几分钟，期间不影响正在跑的任务。', { title: '构建开发环境', okLabel: '开始构建' })) return
    const list = packages.split(/[\s,，]+/).map(x => x.trim()).filter(Boolean)
    run(() => post('api/devenv/build', { packages: list, features, mirrors }), '开始构建', s.reload)
  }

  const repack = async (devImage: string, tag: string) => {
    if (!await confirmAction(`直接复用本机已有的开发镜像 ${tag} 并封装当前 Pi 版本？跳过系统包重下，通常 20–60 秒即可完成。`, { title: '极速复用开发镜像', okLabel: '立即封装' })) return
    run(() => post('api/devenv/repack', { devImage, mirrors }), `开始基于 ${tag} 封装当前 Pi`, s.reload)
  }

  const loadPreset = (img: any) => {
    setPackages((img.packages || []).join(' '))
    setFeatures(img.features || [])
    setSeededFrom(img.tag || '')
    toast(`已载入开发镜像 ${img.tag} 的选配到重建表单`)
  }

  const removeDev = async (img: any) => {
    if (!await confirmAction(`删除本机开发镜像 ${img.tag}（${img.size}）？`, { title: '删除开发镜像', danger: true, okLabel: '确认删除' })) return
    run(() => post('api/devenv/remove', { image: img.image }), '已删除开发镜像', s.reload)
  }

  const apply = async (image: string) => {
    if (!await confirmAction(hostPi ? `将 ${image} 设为备用镜像？这不会改变当前宿主机运行模式。` : `让容器任务改用 ${image}？正在跑的任务不受影响，要回退时在「AI 工具版本」页（Pi 容器镜像页签）切回原来的镜像即可。`, { title: '切换开发环境', okLabel: '确认切换' })) return
    run(async () => { await post('api/devenv/apply', { image }); toast(hostPi ? '已更新备用镜像，Pi 仍在宿主机运行' : '新容器任务改用新开发环境') }, undefined, s.reload)
  }

  const cleanCache = async (bucket: string, label: string) => {
    const desc = bucket === 'all'
      ? '清空所有跨任务包下载缓存（npm、pnpm、pip、uv、Go、Cargo、Playwright 等）？全局安装的工具（~/superagent-tools）会完整保留。'
      : `清空「${label}」缓存目录？下次安装依赖时会自动重新拉取。`
    if (!await confirmAction(desc, { title: '清理共享缓存', danger: bucket === 'all', okLabel: '确认清理' })) return
    run(async () => {
      const r = await post<any>('api/devenv/cache/clean', { bucket })
      toast(`已清理 ${label}，释放 ${bytes(r?.freedBytes || 0) || '0 B'}`)
    }, undefined, s.reload)
  }

  const [syncingBrowser, setSyncingBrowser] = useState(false)
  const syncBrowser = async (force = false) => {
    if (syncingBrowser) return
    setSyncingBrowser(true)
    try {
      const r = await post<any>('api/devenv/browser/sync', { force })
      const srcLabel = r?.source === 'container' ? '从本地容器镜像极速导出' : r?.source === 'cached' ? '复用已有共享浏览器并补齐 CLI' : '在线安装'
      toast(`共享测试浏览器已就绪（${srcLabel}）`)
      s.reload()
    } catch (e: any) {
      toast(e?.message || '同步共享测试浏览器失败')
    } finally {
      setSyncingBrowser(false)
    }
  }

  return <div className="page">
    <header className="phead">
      <div>
        <h1>统一开发与编译环境</h1>
        <p className="phead__sub">全部 AI 工具共用的编译工具链、SDK 与跨任务下载缓存（C/C++ / Rust / Go / Python / Node / Java / Playwright）</p>
      </div>
    </header>

    <Loading d={d} err={s.err} />
    {readBackup && !d && s.err && <button type="button" onClick={() => setReadBackup(false)}>返回共享开发环境</button>}
    {d && <>
      <section className="card" aria-label="Pi 运行环境">
        <div className="headrow">
          <div>
            <h2>Pi 运行环境</h2>
            <strong>{piLauncherLabel(d.piLauncherMode, d.piSharedEnabled ?? shared?.enabled)}</strong>
          </div>
          <a href="#/tools">AI 工具版本 →</a>
        </div>
        {hostPi && <>
          <p className="meta">当前 Pi 启动器不依赖独立镜像。要切回容器，请先将服务的 Pi 启动器改回容器模式并重启服务。仅选择镜像不会切换模式。</p>
          <div className="actions">
            <button type="button" onClick={() => setReadBackup(!readBackup)}>
              {readBackup ? '收起备用开发镜像' : '手动读取备用开发镜像'}
            </button>
            <a href="#/pi">管理备用 Pi 镜像 →</a>
          </div>
        </>}
      </section>

      {showImages && !d.base && d.recommendedDev && !building && (
        <div className="alert" data-lv="warn">
          <div className="headrow">
            <span>
              <b>所选容器镜像没有开发环境底座</b>（可能刚升级了精简版 Pi）。
              本机保留历史开发镜像 <b className="mono">{d.recommendedDev.tag}</b>（{d.recommendedDev.size}，组件：{formatFeatures(d.recommendedDev.features)}），可直接极速复用。
            </span>
            <button className="primary" disabled={busy} onClick={() => void repack(d.recommendedDev.image, d.recommendedDev.tag)}>
              一键极速复用（约 20 秒）
            </button>
          </div>
        </div>
      )}

      {showImages && <div className="card">
        <h2>{hostPi ? '备用镜像状态' : '当前镜像状态'}</h2>
        <dl className="kvs">
          <dt>{hostPi ? '备用镜像' : '执行者镜像'}</dt><dd className="mono">{d.image}</dd>
          <dt>开发底座</dt><dd className="mono">{d.base || <span className="warn">（未基于开发镜像构建）</span>}</dd>
          <dt>额外系统包</dt><dd>{(d.packages || []).join(' ') || '—'}</dd>
          <dt>可选组件</dt><dd>{formatFeatures(d.features)}</dd>
        </dl>
        {d.imagesError && <p className="warn">{d.imagesError}</p>}
      </div>}

      {shared && <section className="card env-shared" aria-label="跨任务共享环境">
        <div className="headrow">
          <div>
            <h2>跨任务共享缓存与全局工具链</h2>
            <p className="meta">
              {shared.enabled ? 'Pi、Claude Code、Codex、OpenCode 和 AGY 可复用宿主机上的依赖缓存与全局 CLI 工具。' : '已关闭共享缓存。下面列出宿主机上已有的缓存与工具。'}
            </p>
          </div>
          <div className="actions">
            <span className="tag" data-tone={shared.enabled ? 'run' : 'bad'}>{shared.enabled ? '共享挂载已开启' : '共享挂载已关闭'}</span>
            <span className="tag" data-tone={shared.mirrorsEnabled ? 'run' : 'done'}>{shared.mirrorsEnabled ? '国内镜像加速' : '官方源'}</span>
            {shared.totalCacheBytes > 0 && (
              <button className="small danger" disabled={busy} onClick={() => void cleanCache('all', '全部共享缓存')}>
                清理全部缓存
              </button>
            )}
          </div>
        </div>

        <div className="kpi-strip env-kpis">
          <div className="kpi-cell">
            <span>共享缓存总占用</span>
            <b>{bytes(shared.totalCacheBytes) || '0 B'}</b>
            <small className="mono">{shared.cacheDir}</small>
          </div>
          <div className="kpi-cell">
            <span>全局共享工具</span>
            <b>{bytes(shared.totalToolsBytes) || '0 B'}</b>
            <small className="mono">{shared.toolsDir}</small>
          </div>
          <div className="kpi-cell">
            <span>已复用生态桶</span>
            <b>{shared.buckets.filter(b => b.bytes > 0).length} / {shared.buckets.length}</b>
            <small>Node · Python · Go · Rust · Browser</small>
          </div>
          <div className="kpi-cell">
            <span>已安装共享 CLI</span>
            <b>{shared.tools.length} 个</b>
            <small>{shared.enabled ? '可在 AI 引擎中复用' : '共享未启用'}</small>
          </div>
        </div>

        <div className="env-buckets">
          {shared.buckets.map(b => (
            <div key={b.id} className={b.bytes > 0 ? 'env-bucket is-active' : 'env-bucket'}>
              <div className="env-bucket__head">
                <div>
                  <b>{b.label}</b>
                  <span className="meta">{b.desc}</span>
                </div>
                <span className="env-bucket__size">{bytes(b.bytes) || '0 B'}</span>
              </div>
              <div className="env-bucket__foot">
                <span className="meta">{b.exists ? `${b.files} 个缓存文件` : '待首次写入'}</span>
                {b.bytes > 0 && (
                  <button type="button" className="ghost small danger" disabled={busy} onClick={() => void cleanCache(b.id, b.label)}>
                    清理
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {shared.browser && (
          <div className="env-browser">
            <div className="headrow">
              <div>
                <h4>共享测试浏览器</h4>
                <p className="meta">
                  {shared.browser.available
                    ? <>Chromium 已就绪（<code className="mono">{shared.browser.chromiumPath}</code>）；{shared.browser.playwrightCliPath ? <>Playwright CLI 已就绪（<code className="mono">playwright</code> / <code className="mono">chromium</code> 可直接调用）</> : '可点击右侧同步补齐共享 Playwright CLI'}。</>
                    : !hostPi && shared.browser.containerHasBrowser
                      ? '检测到容器开发镜像已预装 Chromium，但宿主机共享缓存目录尚未同步；点击右侧按钮可免下载直接导出供 Claude Code / Codex / AGY 等引擎识别调用。'
                      : '宿主机共享缓存中尚未安装 Chromium，可按需安装。'}
                </p>
              </div>
              <div className="actions">
                <span className="tag" data-tone={shared.browser.available ? 'run' : 'human'}>
                  {shared.browser.available ? '浏览器已就绪' : '待同步到宿主机'}
                </span>
                <button
                  type="button"
                  className={shared.browser.available ? 'small' : 'primary small'}
                  disabled={busy || syncingBrowser}
                  onClick={() => void syncBrowser(Boolean(shared.browser?.available))}
                >
                  {syncingBrowser ? '同步中…' : shared.browser.available ? '重新同步 / 修复 CLI' : '同步/安装共享测试浏览器'}
                </button>
              </div>
            </div>
          </div>
        )}

        {shared.tools.length > 0 && (
          <div className="env-tools">
            <h4>共享全局 CLI（<span className="mono">{shared.toolsDir}</span>）</h4>
            <div className="env-toollist">
              {shared.tools.map(t => <code key={t} className="env-tool">{t}</code>)}
            </div>
          </div>
        )}

        {((shared.sdks && shared.sdks.length > 0) || (shared.venvs && shared.venvs.length > 0)) && (
          <div className="env-tools">
            <h4>AI 任务持久化的共享 SDK 与虚拟环境（可跨任务直接复用）</h4>
            <div className="env-toollist">
              {(shared.sdks ?? []).map(sdk => (
                <code key={`sdk:${sdk}`} className="env-tool" title={`${shared.toolsDir}/sdks/${sdk}`}>SDK: {sdk}</code>
              ))}
              {(shared.venvs ?? []).map(v => (
                <code key={`venv:${v}`} className="env-tool" title={`${shared.toolsDir}/venvs/${v}`}>Venv: {v}</code>
              ))}
            </div>
          </div>
        )}
      </section>}

      {hostTools && <section className="card" aria-label="宿主机 SSH 与常用 CLI 工具">
        <div className="headrow">
          <div>
            <h2>宿主机 SSH 与全局编译工具链</h2>
            <p className="meta">
              巡检全部 AI 工具共享的 C/C++、Rust、Go、JDK、Python、Node 编译器与 SSH 配置。工单 SSH 连接请在
              {' '}<a href="#/connections">连接中心 → SSH</a> 配置。
            </p>
          </div>
          <div className="actions">
            <span className="tag" data-tone={hostTools.sshDirSecure && hostTools.sshConfigExists ? 'run' : 'human'}>
              {hostTools.sshDirSecure ? 'SSH ~/.ssh 权限安全 (700)' : hostTools.sshDirExists ? '~/.ssh 权限待加固' : '未初始化 ~/.ssh'}
            </span>
            {hostTools.gitGithubProxy && <span className="tag" data-tone="run">GitHub 代理：{hostTools.gitGithubProxy}</span>}
          </div>
        </div>
        <div className="env-toollist" style={{ marginTop: 10 }}>
          {hostTools.tools.map(t => (
            <code
              key={t.name}
              className="env-tool"
              title={t.path ? `${t.label}：${t.path}` : `${t.label}：未安装`}
              style={t.available ? undefined : { opacity: 0.45 }}
            >
              {t.available ? '✓' : '✗'} {t.name}
            </code>
          ))}
        </div>
      </section>}

      {showImages && <><div className="card">
        <h2>重建开发环境镜像</h2>
        {seededFrom && !d.base && <p className="meta">已自动带入历史开发镜像 <span className="mono">{seededFrom}</span> 的组件与系统包配置，避免丢失原有选配。</p>}
        <label className="field"><span>额外系统包</span><small className="hint">Debian 包名，空格分开，比如 libmagic1 ffmpeg imagemagick</small>
          <input className="mono" value={packages} disabled={building} onChange={e => setPackages(e.target.value)} /></label>
        {(d.available?.features || []).map((f: string) => <label className="check" key={f}>
          <input type="checkbox" checked={features.includes(f)} disabled={building} onChange={() => toggle(f)} />
          <span><b>{FEATURE_WORD[f]?.[0] || f}</b><small className="hint">{FEATURE_WORD[f]?.[1]}</small></span></label>)}
        <label className="check"><input type="checkbox" checked={mirrors} disabled={building} onChange={e => setMirrors(e.target.checked)} />
          <span><b>构建时用国内镜像源（含 Pi 安装与自动重试兜底）</b><small className="hint">阿里云 Debian/PyPI、npmmirror、goproxy.cn；关掉则全程用官方源</small></span></label>
        <div className="actions"><button className="primary" disabled={busy || building} onClick={() => void build()}>{building ? '构建中…' : '全量构建'}</button></div>
        {job && <>
          <p className="meta">
            {job.mode === 'repack' ? '极速复用封装 ' : ''}<span className="mono">{job.piImage || job.devImage}</span>：{job.state === 'running' ? `进行中，已开始 ${ago(job.startedAt)}` : job.state === 'done' ? `已完成 ${ago(job.endedAt)}` : <span className="warn">失败：{job.error}</span>}
          </p>
          <pre>{job.log.slice(-40).join('\n') || '…'}</pre>
          {job.state === 'done' && job.piImage && job.piImage !== d.image && <button className="primary" disabled={busy} onClick={() => void apply(job.piImage)}>{hostPi ? '设为备用镜像' : '让新容器任务改用这个环境'}</button>}
        </>}
      </div>

      <h2>本机开发镜像（可直接极速复用）</h2>
      {(d.devImages || []).map((i: any) => <div className="row env-imgrow" key={i.image}>
        <div>
          <b className="mono">{i.tag}{i.image === d.base ? (hostPi ? '（已选备用）' : '（当前在用）') : ''}</b>
          <span className="meta">
            {i.size} · {ago(i.createdAt)} · 组件：{formatFeatures(i.features)}{i.packages?.length ? ` · 额外包：${i.packages.join(' ')}` : ''}
          </span>
        </div>
        <div className="actions">
          <button disabled={busy || building} onClick={() => void repack(i.image, i.tag)}>封装当前 Pi</button>
          <button className="ghost" disabled={building} onClick={() => loadPreset(i)}>载入配置</button>
          {i.image !== d.base && <button className="ghost danger" disabled={busy || building} onClick={() => void removeDev(i)}>删除</button>}
        </div>
      </div>)}
      {!(d.devImages || []).length && !d.imagesError && <Empty>还没有构建过开发镜像。</Empty>}
      </>}
    </>}
  </div>
}
