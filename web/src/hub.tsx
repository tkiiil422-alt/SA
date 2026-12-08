/**
 * 全能能力与插件中心（`#/hub` · SuperAgent 3.0）。
 *
 * 以「简单直接、一看就懂、一用就会」为核心：
 * - 顶部四象限（办公 / 编程 / 规划 / 设计）一键开箱使用，提交后直接进入实时工作台；
 * - 万物皆插件：支持所有系统与业务插件一键热启停，支持可视化向导或 JSON 在线开发自定义插件，零重启热生效并在线试跑。
 */
import { useEffect, useMemo, useState } from 'react'
import { del, post, put } from './api'
import { useDisabledPlugins } from './components/AppShell'
import { usePoll } from './hooks'
import { Empty, Sheet, Skeleton, confirmAction, toast, useAction } from './ui'
import type { AgentPresetRecord, HubSummaryResponse, PluginCategory, PluginDescriptor } from '../../src/shared/api-types.ts'

const CATEGORY_LABEL: Record<string, string> = {
  all: '全部',
  office: '办公',
  coding: '编程',
  planning: '规划',
  design: '设计',
  integration: '外部集成',
  custom: '自定义',
  core: '核心与垂直',
}

const ENGINE_NAME: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (AGY)',
  pi: 'Pi 容器',
  opencode: 'OpenCode',
  script: '0 Token 脚本',
}

const QUADRANT_IDS = ['preset-office', 'preset-coding', 'preset-planning', 'preset-design'] as const
const QUADRANT_BADGE: Record<string, { tag: string; color: string }> = {
  'preset-office': { tag: '办公文档', color: '#E5A54B' },
  'preset-coding': { tag: '编程工程', color: '#E08B5B' },
  'preset-planning': { tag: '方案规划', color: '#6B9EFF' },
  'preset-design': { tag: '界面设计', color: '#34C782' },
}

function categoryOf(p: PluginDescriptor): PluginCategory {
  if (p.category) return p.category
  if (p.id === 'engineering-factory') return 'coding'
  if (p.id === 'missions') return 'planning'
  return 'core'
}

type HubTab = 'presets' | 'plugins' | 'engines' | 'develop'

function readHubTabFromHash(): HubTab {
  const query = location.hash.split('?')[1] ?? ''
  const raw = new URLSearchParams(query).get('tab')
  if (raw === 'plugins' || raw === 'engines' || raw === 'develop' || raw === 'presets') return raw
  return 'presets'
}

export function HubPage() {
  const disabledPlugins = useDisabledPlugins()
  const { d, err, reload } = usePoll<HubSummaryResponse>('api/hub/summary', 15000)
  const runnersPoll = usePoll<{ items: { id: string; name: string; kind: string; available: boolean; detail?: string }[]; scripts: { id: string; name?: string; description: string }[] }>('api/runners', 60000)
  const [tab, setTab] = useState<HubTab>(readHubTabFromHash)
  const selectTab = (next: HubTab) => {
    setTab(next)
    const targetHash = next === 'presets' ? '#/hub' : `#/hub?tab=${next}`
    if (location.hash !== targetHash) {
      try { history.replaceState(null, '', targetHash) } catch { location.hash = targetHash }
    }
  }
  useEffect(() => {
    const sync = () => {
      if (location.hash.startsWith('#/hub')) setTab(readHubTabFromHash())
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])
  const [catFilter, setCatFilter] = useState<string>('all')
  const [launchPreset, setLaunchPreset] = useState<AgentPresetRecord | null>(null)
  const [newPresetOpen, setNewPresetOpen] = useState(false)
  const [testTarget, setTestTarget] = useState<{ pluginId: string; actionName: string } | null>(null)
  const { busy, run } = useAction()

  // Custom Plugin Studio state
  const [editorMode, setEditorMode] = useState<'form' | 'json'>('form')
  const [draftId, setDraftId] = useState('custom-my-tool')
  const [draftName, setDraftName] = useState('我的自定义助手插件')
  const [draftDesc, setDraftDesc] = useState('零代码封装团队常用接口或知识模板')
  const [draftCategory, setDraftCategory] = useState<'office' | 'coding' | 'planning' | 'design' | 'integration' | 'custom'>('custom')
  const [draftDirPrompt, setDraftDirPrompt] = useState('')
  const [draftWorkerPrompt, setDraftWorkerPrompt] = useState('')
  const [actName, setActName] = useState('custom_ping')
  const [actLabel, setActLabel] = useState('执行一次自定义检查')
  const [actDesc, setActDesc] = useState('通过声明式插件快速返回结构化结果')
  const [actRisk, setActRisk] = useState<'read' | 'action' | 'high_risk'>('read')
  const [actKind, setActKind] = useState<'http' | 'command' | 'prompt_template'>('prompt_template')
  const [httpMethod, setHttpMethod] = useState<'GET' | 'POST'>('GET')
  const [httpUrl, setHttpUrl] = useState('https://httpbin.org/get?q={{query}}')
  const [httpBody, setHttpBody] = useState('{"query":"{{query}}"}')
  const [cmdBin, setCmdBin] = useState('df')
  const [cmdArgs, setCmdArgs] = useState('-h')
  const [tplBody, setTplBody] = useState('收到参数 {{topic}}，请按标准 SOP 分三点输出结论与下一步。')
  const [jsonDraft, setJsonDraft] = useState('')

  const presets = d?.presets ?? []
  const plugins = d?.plugins ?? []
  const customManifests = (d?.customPlugins ?? []) as Array<{ id: string; name: string; description: string; actions?: Array<{ name: string; label: string }> }>
  const templates = d?.templates ?? []

  const quadrantPresets = useMemo(
    () => QUADRANT_IDS.map(id => presets.find(p => p.id === id)).filter((x): x is AgentPresetRecord => Boolean(x)),
    [presets],
  )

  const filteredPlugins = useMemo(
    () => (catFilter === 'all' ? plugins : plugins.filter(p => categoryOf(p) === catFilter)),
    [plugins, catFilter],
  )

  const buildManifestFromForm = () => ({
    id: draftId.trim(),
    name: draftName.trim(),
    description: draftDesc.trim(),
    version: '1.0.0',
    category: draftCategory,
    ...(draftDirPrompt.trim() ? { directorPrompt: draftDirPrompt.trim() } : {}),
    ...(draftWorkerPrompt.trim() ? { workerPrompt: draftWorkerPrompt.trim() } : {}),
    actions: actName.trim()
      ? [{
          name: actName.trim(),
          label: actLabel.trim() || actName.trim(),
          description: actDesc.trim() || '自定义插件动作',
          risk: actRisk,
          kind: actKind,
          ...(actKind === 'http'
            ? {
                http: {
                  method: httpMethod,
                  url: httpUrl.trim(),
                  ...(httpMethod === 'POST' && httpBody.trim() ? { bodyTemplate: httpBody } : {}),
                  timeoutMs: 15000,
                },
              }
            : actKind === 'command'
              ? {
                  command: {
                    command: cmdBin.trim(),
                    args: cmdArgs.split(/\s+/).map(s => s.trim()).filter(Boolean),
                    timeoutMs: 20000,
                  },
                }
              : { promptTemplate: { template: tplBody } }),
        }]
      : [],
  })

  const loadManifestIntoEditor = (m: any) => {
    setDraftId(m.id || 'custom-plugin')
    setDraftName(m.name || '')
    setDraftDesc(m.description || '')
    setDraftCategory(m.category || 'custom')
    setDraftDirPrompt(m.directorPrompt || '')
    setDraftWorkerPrompt(m.workerPrompt || '')
    const a = Array.isArray(m.actions) && m.actions[0] ? m.actions[0] : undefined
    if (a) {
      setActName(a.name || 'custom_action')
      setActLabel(a.label || a.name || '')
      setActDesc(a.description || '')
      setActRisk(a.risk || 'read')
      setActKind(a.kind || 'prompt_template')
      if (a.http) {
        setHttpMethod(a.http.method === 'POST' ? 'POST' : 'GET')
        setHttpUrl(a.http.url || '')
        setHttpBody(a.http.bodyTemplate || '')
      }
      if (a.command) {
        setCmdBin(a.command.command || '')
        setCmdArgs(Array.isArray(a.command.args) ? a.command.args.join(' ') : '')
      }
      if (a.promptTemplate) {
        setTplBody(a.promptTemplate.template || '')
      }
    }
    setJsonDraft(JSON.stringify(m, null, 2))
  }

  const switchEditorMode = (next: 'form' | 'json') => {
    if (next === 'json') {
      setJsonDraft(JSON.stringify(buildManifestFromForm(), null, 2))
    } else if (jsonDraft.trim()) {
      try {
        loadManifestIntoEditor(JSON.parse(jsonDraft))
      } catch {
        toast('JSON 格式有误，暂保持当前表单内容', true)
      }
    }
    setEditorMode(next)
  }

  const installCustomPlugin = () => {
    let payload: unknown
    if (editorMode === 'json') {
      try {
        payload = JSON.parse(jsonDraft)
      } catch {
        toast('JSON 语法错误，请检查括号与引号', true)
        return
      }
    } else {
      payload = buildManifestFromForm()
    }
    void run(async () => {
      await post('api/plugins/custom', payload)
      window.dispatchEvent(new Event('sa-plugins-changed'))
      reload()
    }, '自定义插件已热加载生效（无需重启服务）')
  }

  const togglePlugin = (p: PluginDescriptor) => {
    void run(async () => {
      await put(`api/plugins/${encodeURIComponent(p.id)}`, { enabled: !p.enabled })
      window.dispatchEvent(new Event('sa-plugins-changed'))
      reload()
    }, `${!p.enabled ? '已启用' : '已停用'}「${p.name}」`)
  }

  const removeCustomPlugin = async (id: string, name: string) => {
    if (!await confirmAction(`确认卸载并删除自定义插件「${name}」(${id})？`, { title: '卸载自定义插件', danger: true, okLabel: '卸载删除' })) return
    void run(async () => {
      await del(`api/plugins/custom/${encodeURIComponent(id)}`)
      window.dispatchEvent(new Event('sa-plugins-changed'))
      reload()
    }, `已卸载「${name}」`)
  }

  const deletePreset = async (p: AgentPresetRecord) => {
    if (!await confirmAction(`删除自定义角色预设「${p.name}」？`, { title: '删除角色预设', danger: true, okLabel: '删除' })) return
    void run(() => del(`api/hub/presets/${encodeURIComponent(p.id)}`), '已删除角色预设', reload)
  }

  return (
    <div className="hub-root">
      <div className="hub-header">
        <div>
          <h1>能力与插件中心</h1>
          <p className="meta">办公、编程、规划、设计全能开箱即用；支持「万物皆插件」零代码自定义扩展并一键热启用。</p>
        </div>
        <div className="hub-header__stats mono">
          <span>可用插件 {plugins.filter(p => p.enabled).length}/{plugins.length}</span>
          <span>·</span>
          <span>技能库 {d?.skillsCount ?? 0}</span>
          <span>·</span>
          <span>外部 MCP {d?.externalMcpCount ?? 0}</span>
        </div>
      </div>

      {err && <p className="warn">加载失败：{err}</p>}
      {!d && !err ? (
        <div className="card"><Skeleton rows={5} /></div>
      ) : <>
      {/* 四象限全能场景快启 */}
      <section aria-label="四大全能场景一键使用">
        <div className="hub-sec__head">
          <h2>四大场景一键开用</h2>
          <span className="meta">选好想做的事，一句话即可直接调动最适合的执行引擎</span>
        </div>
        <div className="hub-quads">
          {quadrantPresets.map(p => {
            const qb = QUADRANT_BADGE[p.id] ?? { tag: '全能', color: '#6B9EFF' }
            return (
              <div key={p.id} className="hub-quadcard">
                <div className="hub-quadcard__top">
                  <span className="wb-engbadge" style={{ ['--eng' as any]: qb.color }}>{qb.tag}</span>
                  <span className="wb-chip">{ENGINE_NAME[p.defaultRunnerId] || p.defaultRunnerId}</span>
                </div>
                <h3>{p.name}</h3>
                <p>{p.description}</p>
                <button type="button" className="primary small" onClick={() => setLaunchPreset(p)}>
                  立即使用
                </button>
              </div>
            )
          })}
        </div>
      </section>

      {/* 四大中心分段标签 */}
      <div className="hub-tabs" role="tablist" aria-label="能力中心功能区">
        <button type="button" role="tab" className="hub-tab" aria-pressed={tab === 'presets'} onClick={() => selectTab('presets')}>
          角色预设 ({presets.length})
        </button>
        <button type="button" role="tab" className="hub-tab" aria-pressed={tab === 'plugins'} onClick={() => selectTab('plugins')}>
          已装插件 ({plugins.length})
        </button>
        <button type="button" role="tab" className="hub-tab" aria-pressed={tab === 'engines'} onClick={() => selectTab('engines')}>
          执行引擎 ({runnersPoll.d?.items?.length ?? d?.runners?.length ?? 0})
        </button>
        <button type="button" role="tab" className="hub-tab" aria-pressed={tab === 'develop'} onClick={() => selectTab('develop')}>
          自定义插件开发 ({customManifests.length})
        </button>
      </div>

      {/* 标签 1：角色预设 */}
      {tab === 'presets' && (
        <section className="hub-section">
          <div className="hub-bar">
            <span className="meta">将常用的系统指令、偏好执行器与插件组合保存成“工位预设”，下次点一下就干活。</span>
            <button type="button" className="primary small" onClick={() => setNewPresetOpen(true)}>+ 新建角色</button>
          </div>
          <div className="hub-grid">
            {presets.map(p => (
              <div key={p.id} className="hub-card">
                <div className="hub-card__head">
                  <b>{p.name}</b>
                  <span className="wb-chip">{p.builtin ? '内置' : '自定义'} · {ENGINE_NAME[p.defaultRunnerId] || p.defaultRunnerId}</span>
                </div>
                <p className="hub-card__desc">{p.description}</p>
                <div className="hub-card__foot">
                  <button type="button" className="btn small" onClick={() => setLaunchPreset(p)}>按此派单</button>
                  {!p.builtin && (
                    <button type="button" className="ghost small danger" disabled={busy} onClick={() => deletePreset(p)}>删除</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 标签 2：已装插件 */}
      {tab === 'plugins' && (
        <section className="hub-section">
          <div className="wb-filters" role="tablist" aria-label="插件分类筛选">
            {(['all', 'office', 'coding', 'planning', 'design', 'integration', 'custom', 'core'] as const).map(c => (
              <button
                key={c}
                type="button"
                role="tab"
                className="wb-pill"
                aria-pressed={catFilter === c}
                onClick={() => setCatFilter(c)}
              >
                {CATEGORY_LABEL[c]}
              </button>
            ))}
          </div>
          <div className="hub-grid">
            {filteredPlugins.map(p => {
              const isCustom = p.source === 'custom'
              const customManifest = isCustom ? customManifests.find(m => m.id === p.id) : undefined
              return (
                <div key={p.id} className={p.enabled ? 'hub-card' : 'hub-card is-off'}>
                  <div className="hub-card__head">
                    <b>{p.name}</b>
                    <span className="wb-chip">{CATEGORY_LABEL[categoryOf(p)] || '扩展'}{isCustom ? ' · 自定义' : ''}</span>
                  </div>
                  <p className="hub-card__desc">{p.description}</p>
                  {p.directorActions.length > 0 && (
                    <div className="hub-actionsline mono">
                      工具：{p.directorActions.slice(0, 4).join(' · ')}{p.directorActions.length > 4 ? ` (+${p.directorActions.length - 4})` : ''}
                    </div>
                  )}
                  <div className="hub-card__foot">
                    <button
                      type="button"
                      className={p.enabled ? 'btn small' : 'primary small'}
                      disabled={busy}
                      onClick={() => togglePlugin(p)}
                    >
                      {p.enabled ? '点击停用' : '点击启用'}
                    </button>
                    {isCustom && customManifest && (
                      <>
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => {
                            loadManifestIntoEditor(customManifest)
                            selectTab('develop')
                          }}
                        >
                          编辑
                        </button>
                        {customManifest.actions?.[0] && (
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => setTestTarget({ pluginId: p.id, actionName: customManifest.actions![0]!.name })}
                          >
                            试跑
                          </button>
                        )}
                        <button type="button" className="ghost small danger" onClick={() => removeCustomPlugin(p.id, p.name)}>卸载</button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
          {filteredPlugins.length === 0 && <Empty>该分类下暂无插件。</Empty>}

          <div className="hub-shortcuts">
            <a className="btn small" href="#/settings/mcp">配置外部 MCP Server（HTTP / SSE / Stdio）</a>
            {!disabledPlugins.has('memory-skills') && (
              <a className="btn small" href="#/memory">管理长期记忆与可进化技能 SOP</a>
            )}
            <a className="btn small" href="#/workbench">打开多引擎直播工作台</a>
          </div>
        </section>
      )}

      {/* 标签 2.5：本机执行引擎与 0 Token 脚本（唯一权威视图） */}
      {tab === 'engines' && (
        <section className="hub-section">
          <div className="hub-bar">
            <span className="meta">统一查看所有已注册执行引擎的可用状态与白名单 0 Token 确定性脚本。</span>
            <div className="actions">
              <a className="btn small" href="#/tools">版本与安装管理 →</a>
              <a className="primary small" href="#/workbench">前往多引擎工作台</a>
            </div>
          </div>
          <div className="hub-grid">
            {(runnersPoll.d?.items ?? d?.runners ?? []).map(rn => (
              <div key={rn.id} className={rn.available ? 'hub-card' : 'hub-card is-off'}>
                <div className="hub-card__head">
                  <b>{rn.name}</b>
                  <span className="wb-chip" data-tone={rn.available ? 'run' : undefined}>
                    {rn.kind === 'script' ? '0 Token' : rn.kind} · {rn.available ? '可用' : '未检测到 CLI'}
                  </span>
                </div>
                <p className="hub-card__desc">{rn.detail || `引擎标识：${rn.id}`}</p>
              </div>
            ))}
          </div>
          <h2>已登记的 0 Token 确定性脚本</h2>
          {!(runnersPoll.d?.scripts?.length) ? (
            <Empty>暂无已登记的 0 Token 确定性脚本。</Empty>
          ) : (
            <div className="hub-grid">
              {runnersPoll.d.scripts.map(sc => (
                <div key={sc.id} className="hub-card">
                  <div className="hub-card__head">
                    <b className="mono">{sc.id}</b>
                    <span className="wb-chip">0 Token</span>
                  </div>
                  <p className="hub-card__desc">{sc.description}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 标签 3：自定义插件开发 */}
      {tab === 'develop' && (
        <section className="hub-section">
          <div className="hub-card">
            <div className="hub-card__head">
              <b>万物皆插件 · 3 步快速接入任何能力</b>
              <div className="wb-modeseg">
                <button type="button" className="wb-modebtn" aria-pressed={editorMode === 'form'} onClick={() => switchEditorMode('form')}>可视化表单</button>
                <button type="button" className="wb-modebtn" aria-pressed={editorMode === 'json'} onClick={() => switchEditorMode('json')}>JSON 清单</button>
              </div>
            </div>
            <p className="meta">挑一个入门示例或直接填写下方字段，点「保存并热加载」即刻让SA助手和系统获得新技能，无需重启后台。</p>
            <div className="wb-quickchips" style={{ margin: '8px 0 12px' }}>
              {templates.map(t => (
                <button
                  key={t.id}
                  type="button"
                  className="wb-chip"
                  onClick={() => {
                    loadManifestIntoEditor(t.manifest)
                    toast(`已载入示例「${t.title}」`)
                  }}
                >
                  载入：{t.title}
                </button>
              ))}
            </div>

            {editorMode === 'form' ? (
              <div className="hub-devform">
                <div className="wb-form2">
                  <label className="field">
                    <span>插件唯一 ID（小写字母/数字/连字符）</span>
                    <input value={draftId} onChange={e => setDraftId(e.target.value)} placeholder="custom-my-tool" />
                  </label>
                  <label className="field">
                    <span>插件展示名称</span>
                    <input value={draftName} onChange={e => setDraftName(e.target.value)} placeholder="我的自定义插件" />
                  </label>
                  <label className="field">
                    <span>所属分类</span>
                    <select value={draftCategory} onChange={e => setDraftCategory(e.target.value as any)}>
                      <option value="custom">自定义工具</option>
                      <option value="office">办公与文档</option>
                      <option value="coding">编程与工程</option>
                      <option value="planning">规划与架构</option>
                      <option value="design">设计与交互</option>
                      <option value="integration">外部系统集成</option>
                    </select>
                  </label>
                </div>
                <label className="field">
                  <span>一句话功能描述</span>
                  <input value={draftDesc} onChange={e => setDraftDesc(e.target.value)} />
                </label>
                <div className="wb-form2">
                  <label className="field">
                    <span>注入SA助手提示词（可选）</span>
                    <textarea rows={2} value={draftDirPrompt} onChange={e => setDraftDirPrompt(e.target.value)} placeholder="告诉SA助手何时调用本插件…" />
                  </label>
                  <label className="field">
                    <span>注入执行工人规范（可选）</span>
                    <textarea rows={2} value={draftWorkerPrompt} onChange={e => setDraftWorkerPrompt(e.target.value)} placeholder="附加到工单工作区 AGENTS.md 的指南…" />
                  </label>
                </div>

                <div className="hub-actionbox">
                  <b>暴露工具动作（供SA助手调用与在线试跑）</b>
                  <div className="wb-form2">
                    <label className="field">
                      <span>动作英文标识（如 custom_ping）</span>
                      <input value={actName} onChange={e => setActName(e.target.value)} />
                    </label>
                    <label className="field">
                      <span>动作中文标题</span>
                      <input value={actLabel} onChange={e => setActLabel(e.target.value)} />
                    </label>
                    <label className="field">
                      <span>实现方式</span>
                      <select value={actKind} onChange={e => setActKind(e.target.value as any)}>
                        <option value="prompt_template">零代码专家模板 (Prompt Template)</option>
                        <option value="http">HTTP REST 接口 (http/https)</option>
                        <option value="command">受控本地脚本/CLI 命令 (无 Shell 注入)</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>权限级别</span>
                      <select value={actRisk} onChange={e => setActRisk(e.target.value as any)}>
                        <option value="read">只读查询（自动直行）</option>
                        <option value="action">常规执行动作</option>
                        <option value="high_risk">高危操作（受高危策略保护）</option>
                      </select>
                    </label>
                  </div>
                  <label className="field">
                    <span>动作功能说明（SA助手据此决定何时调用）</span>
                    <input value={actDesc} onChange={e => setActDesc(e.target.value)} />
                  </label>

                  {actKind === 'http' && (
                    <div className="wb-form2">
                      <label className="field">
                        <span>请求方式</span>
                        <select value={httpMethod} onChange={e => setHttpMethod(e.target.value as any)}>
                          <option value="GET">GET</option>
                          <option value="POST">POST</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>URL（可用 {'{{param}}'} 参数插值）</span>
                        <input value={httpUrl} onChange={e => setHttpUrl(e.target.value)} />
                      </label>
                      {httpMethod === 'POST' && (
                        <label className="field">
                          <span>JSON 请求体模板</span>
                          <input value={httpBody} onChange={e => setHttpBody(e.target.value)} />
                        </label>
                      )}
                    </div>
                  )}
                  {actKind === 'command' && (
                    <div className="wb-form2">
                      <label className="field">
                        <span>可执行程序（如 python3 / node / df）</span>
                        <input value={cmdBin} onChange={e => setCmdBin(e.target.value)} />
                      </label>
                      <label className="field">
                        <span>参数列表（空格分隔，支持 {'{{param}}'}）</span>
                        <input value={cmdArgs} onChange={e => setCmdArgs(e.target.value)} />
                      </label>
                    </div>
                  )}
                  {actKind === 'prompt_template' && (
                    <label className="field">
                      <span>模板正文（支持 {'{{param}}'} 变量插值）</span>
                      <textarea rows={3} value={tplBody} onChange={e => setTplBody(e.target.value)} />
                    </label>
                  )}
                </div>
              </div>
            ) : (
              <textarea
                className="hub-jsoned mono"
                rows={16}
                value={jsonDraft}
                onChange={e => setJsonDraft(e.target.value)}
                spellCheck={false}
              />
            )}

            <div className="actions" style={{ marginTop: 12 }}>
              <button type="button" className="primary" disabled={busy} onClick={installCustomPlugin}>
                保存并热加载插件
              </button>
              {customManifests.some(m => m.id === draftId.trim()) && actName.trim() && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setTestTarget({ pluginId: draftId.trim(), actionName: actName.trim() })}
                >
                  在线试跑当前动作
                </button>
              )}
            </div>
          </div>
        </section>
      )}
      </>}

      {launchPreset && (
        <HubLaunchModal
          preset={launchPreset}
          onClose={() => setLaunchPreset(null)}
          onLaunched={ticketId => {
            setLaunchPreset(null)
            location.hash = ticketId ? `#/workbench/${encodeURIComponent(ticketId)}` : '#/workbench'
          }}
        />
      )}

      {newPresetOpen && (
        <NewPresetModal
          onClose={() => setNewPresetOpen(false)}
          onSaved={() => {
            setNewPresetOpen(false)
            reload()
          }}
        />
      )}

      {testTarget && (
        <CustomPluginTestModal
          pluginId={testTarget.pluginId}
          actionName={testTarget.actionName}
          onClose={() => setTestTarget(null)}
        />
      )}
    </div>
  )
}

function HubLaunchModal({
  preset,
  onClose,
  onLaunched,
}: {
  preset: AgentPresetRecord
  onClose: () => void
  onLaunched: (ticketId?: string) => void
}) {
  const projects = usePoll<any>('api/projects', 60000)
  const [prompt, setPrompt] = useState('')
  const [runnerId, setRunnerId] = useState(preset.defaultRunnerId || 'pi')
  const [permissionMode, setPermissionMode] = useState('')
  const [projectId, setProjectId] = useState('')
  const [projectMode, setProjectMode] = useState<'worktree' | 'copy' | 'direct'>('worktree')
  const { busy, run } = useAction()

  const submit = () => {
    if (!prompt.trim()) return
    void run(async () => {
      const r = await post('api/hub/launch', {
        presetId: preset.id,
        prompt: prompt.trim(),
        runnerId,
        ...(permissionMode ? { permissionMode } : {}),
        ...(projectId ? { projectId, projectMode } : {}),
      })
      onLaunched(r?.ticketId)
    }, `已按「${preset.name}」派发任务`)
  }

  return (
    <Sheet title={`使用「${preset.name}」`} onClose={onClose}>
      <p className="meta">{preset.description}</p>
      <div className="wb-form2">
        <label className="field">
          <span>执行引擎</span>
          <select value={runnerId} onChange={e => setRunnerId(e.target.value)}>
            <option value="claude-code">Claude Code（擅长架构与编程设计）</option>
            <option value="codex">Codex（擅长定点修复与测试审查）</option>
            <option value="agy">Antigravity (AGY)（Google 代理编程与规划）</option>
            <option value="pi">Pi 容器（全能安全沙箱与办公处理）</option>
            <option value="opencode">OpenCode CLI</option>
          </select>
        </label>
        <label className="field">
          <span>关联项目库（可选）</span>
          <select value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">独立空白工作区</option>
            {(projects.d?.items ?? []).filter((p: any) => p.status === 'ready').map((p: any) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="field">
        <span>AI 执行权限（最高完全权限）</span>
        <select value={permissionMode} onChange={e => setPermissionMode(e.target.value)}>
          <option value="">默认（跟随全局执行设置）</option>
          <option value="bypassPermissions">⚡ 完全权限（最高权限：跳过全部审批与沙箱，完全执行所有操作）</option>
          <option value="auto">智能全自动（自动放行常规修改与命令）</option>
          <option value="acceptEdits">自动编辑（自动修改工作区文件）</option>
          <option value="dontAsk">非交互免确认</option>
          <option value="manual">谨慎受限（工作区沙箱保护）</option>
          <option value="plan">仅规划只读（禁止修改文件）</option>
        </select>
      </label>
      {projectId && (
        <label className="field">
          <span>工作区模式</span>
          <select value={projectMode} onChange={e => setProjectMode(e.target.value as any)}>
            <option value="worktree">worktree 隔离分支（推荐）</option>
            <option value="copy">独立完整副本</option>
            <option value="direct">直接修改原件</option>
          </select>
        </label>
      )}
      <label className="field">
        <span>你想让它完成什么？</span>
        <textarea rows={4} autoFocus value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="写一句具体需求与验收期望…" />
      </label>
      <div className="actions">
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary" disabled={busy || !prompt.trim()} onClick={submit}>立即开工并看直播</button>
      </div>
    </Sheet>
  )
}

function NewPresetModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [rolePrompt, setRolePrompt] = useState('')
  const [defaultRunnerId, setDefaultRunnerId] = useState('claude-code')
  const { busy, run } = useAction()

  const submit = () => {
    if (!name.trim() || !description.trim() || !rolePrompt.trim()) return
    void run(() => post('api/hub/presets', {
      name: name.trim(),
      description: description.trim(),
      rolePrompt: rolePrompt.trim(),
      defaultRunnerId,
    }), '已保存自定义角色预设', onSaved)
  }

  return (
    <Sheet title="新建全能角色预设" onClose={onClose}>
      <label className="field">
        <span>角色名称</span>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="例如：周报财务对账专员" />
      </label>
      <label className="field">
        <span>一句话简介</span>
        <input value={description} onChange={e => setDescription(e.target.value)} placeholder="说明这个角色最擅长处理什么工作" />
      </label>
      <label className="field">
        <span>默认执行引擎</span>
        <select value={defaultRunnerId} onChange={e => setDefaultRunnerId(e.target.value)}>
          <option value="claude-code">Claude Code</option>
          <option value="codex">Codex</option>
          <option value="agy">Antigravity (AGY)</option>
          <option value="pi">Pi 容器</option>
          <option value="opencode">OpenCode</option>
        </select>
      </label>
      <label className="field">
        <span>角色行动指引（派单时自动前置注入）</span>
        <textarea rows={4} value={rolePrompt} onChange={e => setRolePrompt(e.target.value)} placeholder="例如：严格按公司口径核对账目，所有输出放到 output/ 并附上验证依据…" />
      </label>
      <div className="actions">
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary" disabled={busy || !name.trim() || !description.trim() || !rolePrompt.trim()} onClick={submit}>
          保存预设
        </button>
      </div>
    </Sheet>
  )
}

function CustomPluginTestModal({
  pluginId,
  actionName,
  onClose,
}: {
  pluginId: string
  actionName: string
  onClose: () => void
}) {
  const [argsText, setArgsText] = useState('{"topic":"SuperAgent 3.0","city":"Beijing","query":"hello"}')
  const [out, setOut] = useState<string>('')
  const { busy, run } = useAction()

  const runTest = () => {
    let args: Record<string, unknown> = {}
    if (argsText.trim()) {
      try {
        args = JSON.parse(argsText)
      } catch {
        toast('参数必须是合法 JSON 对象', true)
        return
      }
    }
    void run(async () => {
      const r = await post(`api/plugins/custom/${encodeURIComponent(pluginId)}/test`, { actionName, args })
      setOut(JSON.stringify(r, null, 2))
    })
  }

  return (
    <Sheet title={`在线试跑：${pluginId} / ${actionName}`} onClose={onClose}>
      <label className="field">
        <span>输入参数（JSON 对象）</span>
        <textarea rows={3} className="mono" value={argsText} onChange={e => setArgsText(e.target.value)} />
      </label>
      <div className="actions">
        <button type="button" className="primary" disabled={busy} onClick={runTest}>立即运行试跑</button>
      </div>
      {out && (
        <pre className="wb-toolout" style={{ marginTop: 10, borderRadius: 10 }}>{out}</pre>
      )}
    </Sheet>
  )
}
