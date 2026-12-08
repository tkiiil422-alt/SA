/**
 * 多 AI 工具版本管理中心（`#/tools` & 兼容老书签 `#/pi`）。
 *
 * 统一管理：
 * - 页签 1：宿主机全局 AI CLI 引擎（Claude Code / OpenAI Codex / Pi CLI / OpenCode）版本检测、认证状态、
 *   npm 最新稳定版拉取、一键安装/升级/版本回退切换（支持国内源并自动回退官方源）与实时终端日志；
 * - 页签 2：Podman 隔离工作区 Pi 容器镜像（继承开发底座重构、版本切换与无用镜像清理）。
 */
import { useEffect, useState } from 'react'
import { post } from './api'
import { ago, usePoll } from './hooks'
import { Empty, Loading, Tabs, confirmAction, toast, useAction } from './ui'
import type { AiToolStatusView, AiToolsStatusResponse } from '../../src/shared/api-types.ts'

const FEATURE_WORD: Record<string, string> = {
  browser: '浏览器测试',
  dbserver: '测试用数据库',
  go: 'Go',
  java: 'Java',
}

function describeDevBrief(base?: string, features?: string[], packages?: string[]): string {
  if (!base) return '精简基础镜像（未含开发环境）'
  const tag = base.split(':').at(-1) || base
  const parts: string[] = []
  if (features?.length) parts.push(features.map(f => FEATURE_WORD[f] || f).join('、'))
  if (packages?.length) parts.push(`+${packages.length} 系统包`)
  return parts.length ? `开发底座 ${tag}（${parts.join('；')}）` : `开发底座 ${tag}（标准开发工具链）`
}

export function AiToolsPage({ initialTab = 'cli' }: { initialTab?: 'cli' | 'pi-container' }) {
  const s = usePoll<AiToolsStatusResponse>('api/tools/status', 4000)
  const { busy, run } = useAction()
  const [tab, setTab] = useState<'cli' | 'pi-container'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  // CLI 多工具安装控制状态
  const [cliMirrors, setCliMirrors] = useState(true)
  const [pickedVersions, setPickedVersions] = useState<Record<string, string>>({})

  // Pi 容器镜像构建状态（保留全部 Podman 容器构建与开发底座继承能力）
  const [piPick, setPiPick] = useState('')
  const [baseImage, setBaseImage] = useState('')
  const [baseSeeded, setBaseSeeded] = useState(false)
  const [piMirrors, setPiMirrors] = useState(true)

  const d = s.d
  const tools = d?.tools ?? []
  const pi = (d?.piContainer ?? undefined) as any
  const job = pi?.job
  const piBuilding = job?.state === 'running'
  const piTarget = piPick || pi?.upgrade || pi?.latest || ''
  const devImages: any[] = pi?.devImages || []

  const anyCliRunning = tools.some(t => t.job?.state === 'running')
  const installedCount = tools.filter(t => t.installed).length
  const upgradableCount = tools.filter(t => Boolean(t.upgrade)).length

  useEffect(() => {
    if (pi && !baseSeeded) {
      setBaseImage(pi.base || pi.recommendedBase || '')
      setBaseSeeded(true)
    }
  }, [pi, baseSeeded])

  const checkAll = () => run(async () => {
    await post('api/tools/check', { includePiContainer: true })
    await s.reload()
  }, '已向 npm 查询全部 AI 工具与容器最新版本')

  const installTool = async (t: AiToolStatusView, chosenVer: string) => {
    const verWord = chosenVer === 'latest' ? (t.latest ? `最新 (${t.latest})` : 'latest') : chosenVer
    const actWord = !t.installed ? '安装' : t.upgrade && chosenVer === (t.upgrade || 'latest') ? '升级' : '安装/切换'
    const ok = await confirmAction(
      `确定在宿主机全局${actWord} ${t.name}（${t.pkg}@${chosenVer} → ${verWord}）？${cliMirrors ? '优先走国内镜像源并在失败时自动回退官方 npm。' : '直接使用官方 npm 源。'}正在运行中的任务不会中断。`,
      { title: `${actWord} ${t.name}`, okLabel: `开始${actWord}` },
    )
    if (!ok) return
    await run(async () => {
      await post('api/tools/install', { toolId: t.id, version: chosenVer, mirrors: cliMirrors })
      await s.reload()
    }, `已启动后台${actWord} ${t.name}`)
  }

  const expectedTag = (v: string, base: string) => {
    const devTag = base && base.startsWith('localhost/superagent-dev:') ? base.slice('localhost/superagent-dev:'.length) : ''
    return devTag ? `${v}-dev${devTag}` : v
  }
  const expectedImage = (v: string, base: string) => `${(pi?.image || 'localhost/superagent-pi:1.6.0').split(':')[0]}:${expectedTag(v, base)}`
  const hasExactImage = (v: string, base: string) => (pi?.images || []).some((i: any) => i.tag === expectedTag(v, base))

  const checkPiOnly = () => run(async () => {
    await post('api/pi/check', {})
    await s.reload()
  }, '已检查 Pi 容器镜像更新')

  const buildPi = async (v: string, chosenBase = baseImage) => {
    const baseTip = chosenBase
      ? `将继承开发底座 ${chosenBase.split(':').at(-1)}（保留 ssh、patch 及已装开发组件），约 20–60 秒完成`
      : '不继承开发底座（仅含精简基础镜像）'
    if (!await confirmAction(`构建 Pi ${v} 镜像？${baseTip}，期间不影响正在跑的任务。`, { title: `构建 Pi ${v}`, okLabel: '开始构建' })) return
    await run(async () => {
      await post('api/pi/build', { version: v, baseImage: chosenBase, mirrors: piMirrors })
      await s.reload()
    }, '开始构建 Pi 容器镜像')
  }

  const applyPi = async (image: string, version?: string) => {
    if (!await confirmAction(`让新任务改用 ${image}${version ? `（Pi ${version}）` : ''}？正在跑的任务不受影响，回退时切回原镜像即可。`, { title: '切换 Pi 容器镜像', okLabel: '确认切换' })) return
    await run(async () => {
      const r = await post('api/pi/apply', { image })
      toast(`新任务改用 Pi ${r.version}`)
      await s.reload()
    })
  }

  const removePi = async (image: string) => {
    if (!await confirmAction(`删除容器镜像 ${image}？`, { title: '删除镜像', danger: true, okLabel: '删除' })) return
    await run(async () => {
      await post('api/pi/remove', { image })
      await s.reload()
    }, '已删除镜像')
  }

  const currentImgObj = (pi?.images || []).find((i: any) => i.current)

  return (
    <div className="aitools-page">
      <header className="phead">
        <div>
          <h1>AI 工具版本管理</h1>
          <p className="phead__sub">
            统一管理 Claude Code、Codex、Pi CLI、OpenCode 与 Podman 容器镜像的检测、安装与版本切换
            {d?.npmPrefix ? <> · 全局目录 <code className="mono">{d.npmPrefix}</code></> : null}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={busy || anyCliRunning} onClick={checkAll}>
            检查全部更新
          </button>
        </div>
      </header>

      <Loading d={d} err={s.err} />

      {d && (
        <>
          <div className="kpi-strip aitools-kpis" aria-label="工具版本概览">
            <div className="kpi-cell">
              <span>已安装 CLI</span>
              <b>{installedCount}<small className="kpi-den"> / {tools.length}</small></b>
              <small>宿主机直跑引擎</small>
            </div>
            <div className={upgradableCount > 0 ? 'kpi-cell is-warn' : 'kpi-cell'}>
              <span>可升级工具</span>
              <b>{upgradableCount}</b>
              <small>{upgradableCount > 0 ? '已有新版本发布' : '当前均保持最新'}</small>
            </div>
            <div className="kpi-cell">
              <span>Pi 容器镜像</span>
              <b>{pi?.version ? `v${pi.version}` : '—'}</b>
              <small>{pi?.upgrade ? `有新版 ${pi.upgrade}` : pi?.base ? '已继承开发底座' : '容器隔离执行器'}</small>
            </div>
            <div className="kpi-cell">
              <span>最近检查</span>
              <b>{ago(d.checkedAt) || '刚刚'}</b>
              <small>{anyCliRunning ? '正在后台安装…' : '每 10 分钟缓存'}</small>
            </div>
          </div>

          <Tabs
            value={tab}
            onChange={v => setTab(v as 'cli' | 'pi-container')}
            items={[
              ['cli', 'AI 命令行工具'],
              ['pi-container', 'Pi 容器镜像（Podman）'],
            ]}
          />

          {tab === 'cli' && (
            <section className="aitools-sec" aria-label="AI 命令行工具版本">
              <div className="aitools-toolbar">
                <label className="check" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={cliMirrors}
                    disabled={anyCliRunning}
                    onChange={e => setCliMirrors(e.target.checked)}
                  />
                  <span>
                    <b>安装与升级时优先使用国内 npm 镜像源（npmmirror）</b>
                    <small className="hint">如国内源同步延迟或失败将自动回退官方 registry.npmjs.org</small>
                  </span>
                </label>
              </div>

              <div className="aitools-grid">
                {tools.map(t => {
                  const chosen = pickedVersions[t.id] ?? t.upgrade ?? t.latest ?? 'latest'
                  const jobRunning = t.job?.state === 'running'
                  const tone = jobRunning ? 'run' : t.upgrade ? 'warn' : t.installed ? 'done' : ''
                  const badgeText = jobRunning
                    ? '安装中…'
                    : !t.installed
                      ? '未安装'
                      : t.upgrade
                        ? `可升级 ${t.upgrade}`
                        : '已是最新'
                  const actionLabel = jobRunning
                    ? '安装中…'
                    : !t.installed
                      ? '一键安装'
                      : t.upgrade && chosen === t.upgrade
                        ? `一键升级 ${t.upgrade}`
                        : chosen === 'latest' && t.upgrade
                          ? `一键升级 ${t.upgrade}`
                          : '安装 / 切换版本'

                  return (
                    <article key={t.id} className="card aitool-card">
                      <div className="aitool-card__head">
                        <div className="aitool-card__brand">
                          <i className="aitool-dot" style={{ background: t.color }} aria-hidden="true" />
                          <b>{t.name}</b>
                          <code className="mono meta">{t.bin}</code>
                        </div>
                        <span className="pill" data-tone={tone || undefined}>{badgeText}</span>
                      </div>

                      <p className="meta aitool-card__desc">{t.description}</p>

                      <dl className="kvs aitool-card__kvs">
                        <dt>当前版本</dt>
                        <dd>
                          {t.version
                            ? <b className="mono">{t.version}</b>
                            : t.installed
                              ? <span className="warn">{t.versionError || '版本解析异常'}</span>
                              : <span className="meta">尚未安装</span>}
                        </dd>
                        <dt>npm 最新</dt>
                        <dd>
                          {t.latest
                            ? <><span className="mono">{t.latest}</span>{t.latestPublishedAt ? <span className="meta"> · {ago(t.latestPublishedAt)}</span> : null}</>
                            : <span className="meta">—</span>}
                        </dd>
                        <dt>包名与路径</dt>
                        <dd>
                          <span className="mono aitool-card__path" title={t.binPath || t.pkg}>{t.binPath || t.pkg}</span>
                        </dd>
                        <dt>本地认证</dt>
                        <dd>
                          {t.configured
                            ? <span className="pill" data-tone="done">已检测本地配置</span>
                            : <span className="meta" title={t.configHint}>未初始化（{t.configHint}）</span>}
                        </dd>
                      </dl>

                      {t.registryError && <p className="warn" style={{ margin: '4px 0 0' }}>{t.registryError}</p>}

                      <div className="aitool-card__ctrl">
                        <select
                          aria-label={`${t.name} 目标版本`}
                          value={chosen}
                          disabled={busy || anyCliRunning}
                          onChange={e => setPickedVersions(prev => ({ ...prev, [t.id]: e.target.value }))}
                        >
                          <option value="latest">latest{t.latest ? `（最新 ${t.latest}）` : ''}</option>
                          {t.releases.map(r => (
                            <option key={r.version} value={r.version}>
                              {r.version}
                              {r.version === t.version ? '（当前）' : ''}
                              {r.version === t.latest ? '（最新）' : ''}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className={t.upgrade || !t.installed ? 'primary' : 'btn'}
                          disabled={busy || anyCliRunning}
                          onClick={() => void installTool(t, chosen)}
                        >
                          {actionLabel}
                        </button>
                      </div>

                      {t.job && (
                        <div className="aitool-job">
                          <div className="fx fx-between" style={{ marginBottom: 4 }}>
                            <span className="meta">
                              任务 <code className="mono">{t.pkg}@{t.job.targetVersion}</code>：
                              {t.job.state === 'running'
                                ? `执行中（开始于 ${ago(t.job.startedAt)}）`
                                : t.job.state === 'done'
                                  ? `完成 ${ago(t.job.endedAt)}${t.job.installedVersion ? ` · 当前 ${t.job.installedVersion}` : ''}`
                                  : <span className="warn">失败：{t.job.error}</span>}
                            </span>
                          </div>
                          <pre className="aitool-log">{t.job.log.slice(-24).join('\n') || '准备执行 npm install…'}</pre>
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            </section>
          )}

          {tab === 'pi-container' && (
            <section className="aitools-sec" aria-label="Pi 容器镜像管理">
              {!pi ? (
                <Empty>当前环境未启用 Podman Pi 容器镜像管理（主机直跑 CLI 仍可正常使用）。</Empty>
              ) : (
                <>
                  <p className="meta" style={{ marginTop: 4 }}>
                    隔离容器沙箱任务运行在装有 Pi 的 Podman 镜像里；构建新版时会自动继承当前开发环境底座，保留 ssh、patch、Python/uv 与系统工具链。
                  </p>

                  <div className="card">
                    <div className="headrow">
                      <h2>当前容器镜像</h2>
                      <button type="button" disabled={busy} onClick={checkPiOnly}>刷新容器检查</button>
                    </div>
                    <dl className="kvs">
                      <dt>Pi 版本</dt>
                      <dd>{pi.version ? <b className="mono">{pi.version}</b> : <span className="warn">{pi.versionError || '未知'}</span>}</dd>
                      <dt>在用镜像</dt>
                      <dd className="mono aitool-card__path">{pi.image}</dd>
                      <dt>开发底座</dt>
                      <dd>
                        {pi.base
                          ? <span className="mono">{describeDevBrief(pi.base, currentImgObj?.features, currentImgObj?.packages)}</span>
                          : <span className="warn">未基于开发环境构建（缺少完整开发工具链）</span>}
                      </dd>
                      <dt>npm 最新</dt>
                      <dd>{pi.latest || '—'}{pi.latestPublishedAt ? `，发布于 ${ago(pi.latestPublishedAt)}` : ''}</dd>
                      <dt>上次检查</dt>
                      <dd>{ago(pi.checkedAt) || '—'}</dd>
                    </dl>
                    {pi.registryError && <p className="warn">{pi.registryError}</p>}
                    {pi.imagesError && <p className="warn">{pi.imagesError}</p>}
                  </div>

                  {!pi.base && pi.recommendedBase && !piBuilding && (
                    <div className="alert" data-lv="warn">
                      当前在用容器镜像缺少开发环境底座，本机保留了开发镜像 <b className="mono">{pi.recommendedBase.split(':').at(-1)}</b>。
                      下方已自动选中该底座，点「构建」约 20 秒即可恢复完整开发环境（或前往 <a href="#/devenv"><b>共享开发环境 →</b></a>）。
                    </div>
                  )}

                  {pi.upgrade && !piBuilding && (
                    <a
                      className="alert"
                      data-lv="info"
                      href="#/tools"
                      onClick={e => {
                        e.preventDefault()
                        const b = pi.base || pi.recommendedBase || ''
                        if (hasExactImage(pi.upgrade, b)) void applyPi(expectedImage(pi.upgrade, b), pi.upgrade)
                        else void buildPi(pi.upgrade, b)
                      }}
                    >
                      有新版本 Pi {pi.upgrade}（容器在用 {pi.version}）。
                      {hasExactImage(pi.upgrade, pi.base || pi.recommendedBase || '')
                        ? '对应开发环境镜像已构建好，点此立即切换。'
                        : '点此保留开发环境并构建新镜像。'}
                    </a>
                  )}

                  <div className="card">
                    <h2>构建新 Pi 容器镜像</h2>
                    <p className="meta">按选中 Pi 版本与开发底座构建隔离容器镜像，完成会自动验证 <span className="mono">pi --version</span> 与全部内置扩展。</p>
                    <div className="cols">
                      <label className="field">
                        <span>Pi 版本</span>
                        <select value={piTarget} onChange={e => setPiPick(e.target.value)} disabled={piBuilding}>
                          {(pi.releases || []).map((r: any) => (
                            <option key={r.version} value={r.version}>
                              {r.version}{r.version === pi.latest ? '（最新）' : ''}{r.version === pi.version ? '（在用）' : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span>开发环境底座（推荐继承，避免丢失 ssh 与开发包）</span>
                        <select value={baseImage} onChange={e => setBaseImage(e.target.value)} disabled={piBuilding}>
                          {devImages.map((dev: any) => (
                            <option key={dev.image} value={dev.image}>
                              {dev.tag}（{dev.size}{dev.features?.length ? ` · ${dev.features.map((f: string) => FEATURE_WORD[f] || f).join('/')}` : ''}{dev.packages?.length ? ` · +${dev.packages.length}包` : ''}{dev.image === pi.base ? ' · 在用' : ''}）
                            </option>
                          ))}
                          <option value="">不继承开发底座（精简基础镜像，仅含基础 CLI/SSH）</option>
                        </select>
                      </label>
                    </div>
                    <label className="check">
                      <input type="checkbox" checked={piMirrors} disabled={piBuilding} onChange={e => setPiMirrors(e.target.checked)} />
                      <span>
                        <b>构建时优先用国内镜像源（npmmirror / 阿里云）</b>
                        <small className="hint">遇网络断连或镜像延迟会自动重试并回退官方 npm 源</small>
                      </span>
                    </label>
                    <div className="actions">
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || piBuilding || !piTarget || expectedImage(piTarget, baseImage) === pi.image}
                        onClick={() => void buildPi(piTarget, baseImage)}
                      >
                        {piBuilding ? '构建中…' : `构建 ${piTarget ? expectedTag(piTarget, baseImage) : ''}`}
                      </button>
                    </div>
                    {job && (
                      <div className="aitool-job">
                        <p className="meta">
                          Pi {job.version}（<span className="mono">{job.image}</span>）：
                          {job.state === 'running'
                            ? `构建中，已开始 ${ago(job.startedAt)}`
                            : job.state === 'done'
                              ? `构建完成 ${ago(job.endedAt)}`
                              : <span className="warn">失败：{job.error}</span>}
                        </p>
                        <pre className="aitool-log">{job.log.slice(-40).join('\n') || '…'}</pre>
                        {job.state === 'done' && job.image !== pi.image && (
                          <button type="button" className="primary" style={{ marginTop: 8 }} disabled={busy} onClick={() => void applyPi(job.image, job.version)}>
                            让新任务改用 {job.image.split(':').at(-1)}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <h2>本机 Pi 容器镜像</h2>
                  {(pi.images || []).map((i: any) => (
                    <div className="row row--split" key={i.image}>
                      <div className="aitool-imginfo">
                        <div>
                          <b className="mono">{i.tag}</b>
                          {i.current && <span className="pill" data-tone="done" style={{ marginLeft: 8 }}>当前在用</span>}
                        </div>
                        <div className="meta">
                          Pi {i.version || '未知'} · {describeDevBrief(i.base, i.features, i.packages)} · {i.size} · {ago(i.createdAt)}
                        </div>
                      </div>
                      {!i.current && (
                        <div className="actions">
                          <button type="button" disabled={busy || piBuilding} onClick={() => void applyPi(i.image, i.version)}>切换到这个</button>
                          <button type="button" className="ghost danger" disabled={busy} onClick={() => void removePi(i.image)}>删除</button>
                        </div>
                      )}
                    </div>
                  ))}
                  {!(pi.images || []).length && <Empty>本机没有 superagent-pi 镜像。</Empty>}
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
