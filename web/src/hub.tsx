/**
 * 能力中心（`#/hub` · GY 智能体）。
 *
 * 4 槽位滑动分段：
 * - 对话渠道（微信 / QQ / 飞书 / 网页，统一「智能体对话渠道」状态与快速重连）
 * - Skill 技能（可进化技能 SOP、已装插件热启停、角色预设与自定义插件开发）
 * - MCP 能力（外部 MCP 服务热开关、在线连通探测、执行引擎与 0 Token 脚本）
 * - 记忆与自动（长期记忆、定时巡检与 Webhook 自动化联动）
 */
import { useEffect, useMemo, useState } from 'react'
import { del, post, put } from './api'
import { useDisabledPlugins } from './components/AppShell'
import { usePoll } from './hooks'
import { Empty, Sheet, Skeleton, confirmAction, toast, useAction } from './ui'
import { Icon } from './icons'
import { McpConnections } from './components/McpConnections'
import { ConnectorsHub } from './components/ConnectorsHub'
import { RunnerModelSelect } from './components/RunnerModelSelect'
import { TeamStudio } from './components/TeamStudio'
import type { AgentPresetRecord, ConsoleModelOption, HubSummaryResponse, PluginCategory, PluginDescriptor, RunnerDescriptor } from '../../src/shared/api-types.ts'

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
  pi: 'Pi（宿主机）',
  opencode: 'OpenCode',
  script: '0 Token 脚本',
}

function categoryOf(p: PluginDescriptor): PluginCategory {
  if (p.category) return p.category
  if (p.id === 'engineering-factory') return 'coding'
  if (p.id === 'missions') return 'planning'
  return 'core'
}

type HubTab = 'channels' | 'skills' | 'mcp' | 'automation'
type SkillSubView = 'skills' | 'plugins' | 'presets' | 'develop'

const HUB_TABS: ReadonlyArray<{ id: HubTab; label: string }> = [
  { id: 'channels', label: '对话渠道' },
  { id: 'skills', label: 'Skill 技能' },
  { id: 'mcp', label: 'MCP 能力' },
  { id: 'automation', label: '记忆与自动' },
]

function readHubRouteFromHash(): { tab: HubTab; skillSub?: SkillSubView } {
  const query = location.hash.split('?')[1] ?? ''
  const raw = new URLSearchParams(query).get('tab')
  if (raw === 'channels') return { tab: 'channels' }
  if (raw === 'skills') return { tab: 'skills', skillSub: 'skills' }
  if (raw === 'plugins') return { tab: 'skills', skillSub: 'plugins' }
  if (raw === 'presets') return { tab: 'skills', skillSub: 'presets' }
  if (raw === 'develop') return { tab: 'skills', skillSub: 'develop' }
  if (raw === 'mcp' || raw === 'engines') return { tab: 'mcp' }
  if (raw === 'automation' || raw === 'memory') return { tab: 'automation' }
  return { tab: 'channels' }
}

interface ChannelStatus {
  enabled?: boolean
  connected?: boolean
  state?: string
  status?: string
  detail?: string
  error?: string
  botName?: string
  accountName?: string
}

interface SkillItem {
  id: string
  name: string
  description?: string
  trigger?: string
  enabled?: boolean
  useCount?: number
  updatedAt?: string
  source?: string
}

interface CustomManifest {
  id: string
  name: string
  description: string
  category?: 'office' | 'coding' | 'planning' | 'design' | 'integration' | 'custom'
  directorPrompt?: string
  workerPrompt?: string
  actions?: Array<{
    name: string
    label?: string
    description?: string
    risk?: 'read' | 'action' | 'high_risk'
    kind?: 'http' | 'command' | 'prompt_template'
    http?: { method?: string; url?: string; bodyTemplate?: string }
    command?: { command?: string; args?: string[] }
    promptTemplate?: { template?: string }
  }>
}

export function HubPage() {
  const disabledPlugins = useDisabledPlugins()
  const { d, err, reload } = usePoll<HubSummaryResponse>('api/hub/summary', 15000)
  const runnersPoll = usePoll<{
    items: RunnerDescriptor[]
    scripts: { id: string; name?: string; description: string }[]
  }>('api/runners', 60000)

  const feishuPoll = usePoll<ChannelStatus>('api/settings/feishu/status', 30000)
  const qqPoll = usePoll<ChannelStatus>('api/settings/qq/status', 30000)
  const wechatPoll = usePoll<ChannelStatus>('api/settings/wechat/status', 30000)
  const skillsPoll = usePoll<{ items?: SkillItem[] }>('api/skills?limit=100', 30000)
  const memPoll = usePoll<{ items?: Array<{ id: string; content?: string; category?: string; updatedAt?: string }> }>('api/memories?limit=12', 45000)

  const initialRoute = useMemo(() => readHubRouteFromHash(), [])
  const [tab, setTab] = useState<HubTab>(initialRoute.tab)
  const [skillSub, setSkillSub] = useState<SkillSubView>(initialRoute.skillSub ?? 'skills')
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const selectTab = (next: HubTab) => {
    setTab(next)
    const targetHash = next === 'channels' ? '#/hub' : `#/hub?tab=${next}`
    if (location.hash !== targetHash) {
      try { history.replaceState(null, '', targetHash) } catch { location.hash = targetHash }
    }
  }

  useEffect(() => {
    const sync = () => {
      if (location.hash.startsWith('#/hub')) {
        const parsed = readHubRouteFromHash()
        setTab(parsed.tab)
        if (parsed.skillSub) setSkillSub(parsed.skillSub)
      }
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
  const customManifests = (d?.customPlugins ?? []) as CustomManifest[]
  const templates = d?.templates ?? []
  const skillItems = skillsPoll.d?.items ?? []
  const memItems = memPoll.d?.items ?? []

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

  const loadManifestIntoEditor = (m: CustomManifest) => {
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
        loadManifestIntoEditor(JSON.parse(jsonDraft) as CustomManifest)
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

  const toggleSkill = (s: SkillItem) => {
    const nextEnabled = s.enabled === false
    void run(async () => {
      await put(`api/skills/${encodeURIComponent(s.id)}`, { enabled: nextEnabled })
      skillsPoll.reload()
      reload()
    }, `${nextEnabled ? '已启用' : '已停用'}技能「${s.name}」`)
  }

  const removeSkill = async (s: SkillItem) => {
    if (!await confirmAction(`确认删除技能「${s.name}」？`, { title: '删除技能', danger: true, okLabel: '删除' })) return
    void run(async () => {
      await del(`api/skills/${encodeURIComponent(s.id)}`)
      skillsPoll.reload()
      reload()
    }, `已删除技能「${s.name}」`)
  }

  const reconnectChannel = (id: 'feishu' | 'qq', label: string) => {
    void run(async () => {
      await post(`api/settings/${id}/reconnect`, {})
      if (id === 'feishu') feishuPoll.reload()
      else qqPoll.reload()
    }, `已触发 ${label} 渠道重连`)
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

  const activeTabIndex = Math.max(0, HUB_TABS.findIndex(t => t.id === tab))

  const channelCards = [
    {
      id: 'web',
      name: '网页端对话',
      badge: '内置直连',
      online: true,
      summary: 'GY 智能体网页工作台与移动端 PWA，支持实时 SSE 流式推理、文件附件与一键建单。',
      href: '#/director',
      actionLabel: '打开 GY 智能体',
      canReconnect: false as const,
    },
    {
      id: 'feishu',
      name: '飞书渠道',
      badge: feishuPoll.d?.connected ? '在线' : feishuPoll.d?.enabled ? '已配置' : '未启用',
      online: Boolean(feishuPoll.d?.connected),
      summary: feishuPoll.d?.detail || feishuPoll.d?.error || '通过飞书长连接接收群聊 / 私聊指令并同步派发任务卡片。',
      href: '#/settings/feishu',
      actionLabel: '配置飞书',
      canReconnect: 'feishu' as const,
    },
    {
      id: 'qq',
      name: 'QQ 渠道',
      badge: qqPoll.d?.connected ? '在线' : qqPoll.d?.enabled ? '已配置' : '未启用',
      online: Boolean(qqPoll.d?.connected),
      summary: qqPoll.d?.detail || qqPoll.d?.error || '接入 QQ 机器人长连接，支持跨端会话接力与任务进度播报。',
      href: '#/settings/qq',
      actionLabel: '配置 QQ',
      canReconnect: 'qq' as const,
    },
    {
      id: 'wechat',
      name: '微信渠道',
      badge: wechatPoll.d?.connected ? '在线' : wechatPoll.d?.enabled ? '已配置' : '未启用',
      online: Boolean(wechatPoll.d?.connected),
      summary: wechatPoll.d?.detail || wechatPoll.d?.error || '绑定个人微信（iLink）后，在微信聊天中直接对话 GY 智能体。',
      href: '#/settings/wechat',
      actionLabel: '配置微信',
      canReconnect: false as const,
    },
  ]

  return (
    <div className="hub-root">
      <div className="hub-header">
        <div>
          <h1>能力中心</h1>
        </div>
        <div className="hub-header__stats mono">
          <span>可用插件 {plugins.filter(p => p.enabled).length}/{plugins.length}</span>
          <span>·</span>
          <span>Skill {skillItems.length || d?.skillsCount || 0}</span>
          <span>·</span>
          <span>已启用 MCP {d?.externalMcpCount ?? 0}</span>
        </div>
      </div>

      {err && <p className="warn">加载失败：{err}</p>}
      {!d && !err ? (
        <div className="card"><Skeleton rows={5} /></div>
      ) : <>
      {/* 4 槽位滑动分段控制器 */}
      <div
        className="seg-track hub-seg"
        role="tablist"
        aria-label="能力中心功能区"
        style={{ ['--seg-index' as string]: activeTabIndex, ['--seg-count' as string]: HUB_TABS.length }}
      >
        <span className="seg-pill" aria-hidden="true" />
        {HUB_TABS.map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={tab === item.id}
            aria-pressed={tab === item.id}
            onClick={() => selectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* 槽位 1：智能体对话渠道 */}
      {tab === 'channels' && (
        <section className="hub-section" aria-label="智能体对话渠道">
          <div className="hub-bar">
            <span className="meta">微信、QQ、飞书与网页端共用同一套 GY 智能体上下文，随时跨端接力对话。</span>
            <a className="primary small" href="#/director">前往 GY 智能体</a>
          </div>
          <div className="hub-grid hub-grid--channels">
            {channelCards.map(ch => (
              <div key={ch.id} className={ch.online ? 'hub-card' : 'hub-card is-off'}>
                <div className="hub-card__head">
                  <b><Icon name={ch.id === 'web' ? 'director' : ch.id === 'wechat' ? 'wechat' : ch.id === 'qq' ? 'councils' : 'connections'} size={19} />{ch.name}</b>
                  <span className="wb-chip" data-tone={ch.online ? 'run' : undefined}>
                    {ch.badge}
                  </span>
                </div>
                <p className="hub-card__desc">{ch.summary}</p>
                <div className="hub-card__foot">
                  <a className="btn small" href={ch.href}>{ch.actionLabel}</a>
                  {ch.canReconnect && (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => reconnectChannel(ch.canReconnect, ch.name)}
                    >
                      重连检测
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <ConnectorsHub showGlobalIm />
        </section>
      )}

      {/* 槽位 2：Skill 技能（含技能 SOP / 插件热启停 / 角色预设 / 自定义开发） */}
      {tab === 'skills' && (
        <section className="hub-section" aria-label="Skill 技能与插件">
          <div className="hub-bar">
            <div className="wb-filters" role="tablist" aria-label="Skill 子视图">
              <button type="button" role="tab" className="wb-pill" aria-pressed={skillSub === 'skills'} onClick={() => setSkillSub('skills')}>
                Skill 技能库 ({skillItems.length || d?.skillsCount || 0})
              </button>
              <button type="button" role="tab" className="wb-pill" aria-pressed={skillSub === 'plugins'} onClick={() => setSkillSub('plugins')}>
                系统插件 ({plugins.length})
              </button>
              <button type="button" role="tab" className="wb-pill" aria-pressed={skillSub === 'presets'} onClick={() => setSkillSub('presets')}>
                角色预设 ({presets.length})
              </button>
              <button type="button" role="tab" className="wb-pill" aria-pressed={skillSub === 'develop'} onClick={() => setSkillSub('develop')}>
                自定义开发 ({customManifests.length})
              </button>
            </div>
            {skillSub === 'presets' && (
              <button type="button" className="primary small" onClick={() => setNewPresetOpen(true)}>+ 新建角色</button>
            )}
            {skillSub === 'skills' && !disabledPlugins.has('memory-skills') && (
              <a className="btn small" href="#/memory">前往技能编辑器 →</a>
            )}
          </div>

          {skillSub === 'skills' && (
            <>
              {skillItems.length === 0 ? (
                <Empty>
                  暂无可进化 Skill 技能 SOP。你可以在 <a href="#/memory">记忆与技能</a> 中新建，或在对话中由 GY 智能体自动沉淀。
                </Empty>
              ) : (
                <div className="hub-grid">
                  {skillItems.map(sk => {
                    const enabled = sk.enabled !== false
                    const open = expandedId === `skill:${sk.id}`
                    return (
                      <div key={sk.id} className={enabled ? 'hub-card' : 'hub-card is-off'}>
                        <div className="hub-card__head">
                          <b>{sk.name}</b>
                          <span className="wb-chip" data-tone={enabled ? 'run' : undefined}>
                            {enabled ? '已启用' : '已停用'}{typeof sk.useCount === 'number' ? ` · ${sk.useCount} 次` : ''}
                          </span>
                        </div>
                        <p className="hub-card__desc">{sk.description || '已沉淀的专家 SOP 技能'}</p>
                        {sk.trigger && (
                          <div className={`acc-body ${open ? 'is-open' : ''}`}>
                            <div className="acc-body__inner">
                              <div className="hub-actionsline mono">触发条件：{sk.trigger}</div>
                            </div>
                          </div>
                        )}
                        <div className="hub-card__foot">
                          <button type="button" className={enabled ? 'btn small' : 'primary small'} disabled={busy} onClick={() => toggleSkill(sk)}>
                            {enabled ? '停用' : '启用'}
                          </button>
                          {sk.trigger && (
                            <button type="button" className="ghost small" onClick={() => setExpandedId(open ? null : `skill:${sk.id}`)}>
                              {open ? '收起' : '触发详情'}
                            </button>
                          )}
                          <button type="button" className="ghost small danger" disabled={busy} onClick={() => removeSkill(sk)}>删除</button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}

          {skillSub === 'plugins' && (
            <>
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
                        {p.enabled && p.id === 'connectors-hub' && (
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => {
                              selectTab('channels')
                              requestAnimationFrame(() => document.getElementById('connectors-hub')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
                            }}
                          >
                            前往配置
                          </button>
                        )}
                        {p.enabled && p.id === 'global-im-channels' && (
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => {
                              selectTab('channels')
                              requestAnimationFrame(() => document.getElementById('global-im-channels')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
                            }}
                          >
                            前往配置
                          </button>
                        )}
                        {p.enabled && p.id === 'chief-team' && (
                          <button type="button" className="ghost small" onClick={() => selectTab('automation')}>
                            前往配置
                          </button>
                        )}
                        {p.enabled && (p.id === 'personal-knowledge' || p.id === 'memory-skills') && (
                          <a className="ghost small" href="#/memory">前往配置</a>
                        )}
                        {p.enabled && p.id === 'personal-browser' && (
                          <a className="ghost small" href="#/director">前往使用</a>
                        )}
                        {isCustom && customManifest && (
                          <>
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => {
                                loadManifestIntoEditor(customManifest)
                                setSkillSub('develop')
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
            </>
          )}

          {skillSub === 'presets' && (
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
              {presets.length === 0 && <Empty>暂无角色预设。</Empty>}
            </div>
          )}

          {skillSub === 'develop' && (
            <div className="hub-card">
              <div className="hub-card__head">
                <b>自定义插件开发 · 3 步热加载</b>
                <div className="wb-modeseg">
                  <button type="button" className="wb-modebtn" aria-pressed={editorMode === 'form'} onClick={() => switchEditorMode('form')}>可视化表单</button>
                  <button type="button" className="wb-modebtn" aria-pressed={editorMode === 'json'} onClick={() => switchEditorMode('json')}>JSON 清单</button>
                </div>
              </div>
              <p className="meta">挑一个入门示例或直接填写下方字段，点「保存并热加载」即刻让 GY 智能体获得新技能，无需重启后台。</p>
              <div className="wb-quickchips" style={{ margin: '8px 0 12px' }}>
                {templates.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    className="wb-chip"
                    onClick={() => {
                      loadManifestIntoEditor(t.manifest as CustomManifest)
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
                      <select value={draftCategory} onChange={e => setDraftCategory(e.target.value as typeof draftCategory)}>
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
                      <span>注入 GY 智能体提示词（可选）</span>
                      <textarea rows={2} value={draftDirPrompt} onChange={e => setDraftDirPrompt(e.target.value)} placeholder="告诉 GY 智能体何时调用本插件…" />
                    </label>
                    <label className="field">
                      <span>注入执行工人规范（可选）</span>
                      <textarea rows={2} value={draftWorkerPrompt} onChange={e => setDraftWorkerPrompt(e.target.value)} placeholder="附加到工单工作区 AGENTS.md 的指南…" />
                    </label>
                  </div>

                  <div className="hub-actionbox">
                    <b>暴露工具动作（供 GY 智能体调用与在线试跑）</b>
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
                        <select value={actKind} onChange={e => setActKind(e.target.value as typeof actKind)}>
                          <option value="prompt_template">零代码专家模板 (Prompt Template)</option>
                          <option value="http">HTTP REST 接口 (http/https)</option>
                          <option value="command">受控本地脚本/CLI 命令 (无 Shell 注入)</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>权限级别</span>
                        <select value={actRisk} onChange={e => setActRisk(e.target.value as typeof actRisk)}>
                          <option value="read">只读查询（自动直行）</option>
                          <option value="action">常规执行动作</option>
                          <option value="high_risk">高危操作（受高危策略保护）</option>
                        </select>
                      </label>
                    </div>
                    <label className="field">
                      <span>动作功能说明（GY 智能体据此决定何时调用）</span>
                      <input value={actDesc} onChange={e => setActDesc(e.target.value)} />
                    </label>

                    {actKind === 'http' && (
                      <div className="wb-form2">
                        <label className="field">
                          <span>请求方式</span>
                          <select value={httpMethod} onChange={e => setHttpMethod(e.target.value as 'GET' | 'POST')}>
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
          )}
        </section>
      )}

      {/* 槽位 3：MCP 能力与执行引擎 */}
      {tab === 'mcp' && (
        <section className="hub-section" aria-label="MCP 能力与执行引擎">
          <McpConnections />

          <h2>本机执行引擎与 0 Token 脚本</h2>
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
          {(runnersPoll.d?.scripts?.length ?? 0) > 0 && (
            <>
              <h2>已登记的 0 Token 确定性脚本</h2>
              <div className="hub-grid">
                {runnersPoll.d!.scripts.map(sc => (
                  <div key={sc.id} className="hub-card">
                    <div className="hub-card__head">
                      <b className="mono">{sc.id}</b>
                      <span className="wb-chip">0 Token</span>
                    </div>
                    <p className="hub-card__desc">{sc.description}</p>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}

      {/* 槽位 4：记忆与自动化 */}
      {tab === 'automation' && (
        <section className="hub-section" aria-label="记忆与自动化">
          <div className="hub-grid">
            {!disabledPlugins.has('memory-skills') && (
              <div className="hub-card">
                <div className="hub-card__head">
                  <b>长期记忆与知识库</b>
                  <span className="wb-chip" data-tone="run">{memItems.length} 条近期记录</span>
                </div>
                <p className="hub-card__desc">管理 GY 智能体跨会话沉淀的偏好、业务上下文与可进化 SOP，支持检索与一键清理。</p>
                <div className="hub-card__foot">
                  <a className="primary small" href="#/memory">管理长期记忆</a>
                </div>
              </div>
            )}
            <div className="hub-card">
              <div className="hub-card__head">
                <b>定时任务与主动巡检</b>
                <span className="wb-chip">Cron / 自动触发</span>
              </div>
              <p className="hub-card__desc">配置每日巡检、定时汇总与后台周期性任务，自动向渠道推送结果。</p>
              <div className="hub-card__foot">
                <a className="primary small" href="#/schedules">管理定时任务</a>
              </div>
            </div>
            <div className="hub-card">
              <div className="hub-card__head">
                <b>Webhook 外部联动</b>
                <span className="wb-chip">事件推送</span>
              </div>
              <p className="hub-card__desc">在工单完成、审批挂起或巡检告警时向外部系统发送签名 Webhook 通知。</p>
              <div className="hub-card__foot">
                <a className="btn small" href="#/settings/webhooks">配置 Webhook</a>
              </div>
            </div>
          </div>

          {memItems.length > 0 && (
            <>
              <h2>最近沉淀的记忆片段</h2>
              <div className="hub-grid">
                {memItems.slice(0, 6).map(m => (
                  <div key={m.id} className="hub-card">
                    <div className="hub-card__head">
                      <b>{m.category || '通用记忆'}</b>
                      <span className="wb-chip mono">{m.updatedAt ? m.updatedAt.slice(0, 10) : '最新'}</span>
                    </div>
                    <p className="hub-card__desc">{m.content || '—'}</p>
                  </div>
                ))}
              </div>
            </>
          )}
          <TeamStudio />
        </section>
      )}
      </>}

      {launchPreset && (
        <HubLaunchModal
          preset={launchPreset}
          runners={runnersPoll.d?.items ?? []}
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
  runners,
  onClose,
  onLaunched,
}: {
  preset: AgentPresetRecord
  runners: readonly RunnerDescriptor[]
  onClose: () => void
  onLaunched: (ticketId?: string) => void
}) {
  const projects = usePoll<{ items?: Array<{ id: string; name: string; status?: string }> }>('api/projects', 60000)
  const models = usePoll<{ default?: string; items?: ConsoleModelOption[] }>('api/models', 60000)
  const [prompt, setPrompt] = useState('')
  const [runnerId, setRunnerId] = useState(preset.defaultRunnerId || 'pi')
  const [model, setModel] = useState(preset.defaultModel || '')
  const [permissionMode, setPermissionMode] = useState('')
  const [projectId, setProjectId] = useState('')
  const [projectMode, setProjectMode] = useState<'worktree' | 'copy' | 'direct'>('worktree')
  const { busy, run } = useAction()
  const gatewayModels = models.d?.items ?? []

  const submit = () => {
    if (!prompt.trim()) return
    void run(async () => {
      const r = await post('api/hub/launch', {
        presetId: preset.id,
        prompt: prompt.trim(),
        runnerId,
        ...(model && runnerId !== 'script' ? { model } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(projectId ? { projectId, projectMode } : {}),
      }) as { ticketId?: string }
      onLaunched(r?.ticketId)
    }, `已按「${preset.name}」派发任务`)
  }

  return (
    <Sheet title={`使用「${preset.name}」`} onClose={onClose}>
      <p className="meta">{preset.description}</p>
      <div className="wb-form2">
        <label className="field">
          <span>执行引擎</span>
          <select
            value={runnerId}
            onChange={e => {
              const nextRunner = e.target.value
              setRunnerId(nextRunner)
              if (nextRunner === 'script') {
                setModel('')
              } else if (nextRunner === 'pi' && model && !gatewayModels.some(m => m.ref === model)) {
                setModel('')
              }
            }}
          >
            <option value="claude-code">Claude Code（擅长架构与编程设计）</option>
            <option value="codex">Codex（擅长定点修复与测试审查）</option>
            <option value="agy">Antigravity (AGY)（Google 代理编程与规划）</option>
            <option value="pi">Pi（宿主机原生，共享全套编译工具链）</option>
            <option value="opencode">OpenCode CLI</option>
          </select>
        </label>
        <div className="field">
          <span>执行模型</span>
          <RunnerModelSelect
            runnerId={runnerId}
            runners={runners}
            gatewayModels={gatewayModels}
            defaultGatewayModel={models.d?.default}
            value={model}
            onChange={setModel}
            disabled={runnerId === 'script'}
            ariaLabel="执行模型"
          />
        </div>
      </div>
      <label className="field">
        <span>关联项目库（可选）</span>
        <select value={projectId} onChange={e => setProjectId(e.target.value)}>
          <option value="">独立空白工作区</option>
          {(projects.d?.items ?? []).filter(p => p.status === 'ready').map(p => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </label>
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
          <select value={projectMode} onChange={e => setProjectMode(e.target.value as 'worktree' | 'copy' | 'direct')}>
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
    <Sheet title="新建角色预设" onClose={onClose}>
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
          <option value="pi">Pi</option>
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
  const [argsText, setArgsText] = useState('{"topic":"GY 智能体","city":"Beijing","query":"hello"}')
  const [out, setOut] = useState<string>('')
  const { busy, run } = useAction()

  const runTest = () => {
    let args: Record<string, unknown> = {}
    try {
      args = JSON.parse(argsText || '{}') as Record<string, unknown>
    } catch {
      toast('测试参数不是合法 JSON', true)
      return
    }
    void run(async () => {
      const r = await post(`api/plugins/custom/${encodeURIComponent(pluginId)}/test`, { actionName, args })
      setOut(JSON.stringify(r, null, 2))
    })
  }

  return (
    <Sheet title={`在线试跑 · ${actionName}`} onClose={onClose}>
      <label className="field">
        <span>输入参数（JSON）</span>
        <textarea className="mono" rows={4} value={argsText} onChange={e => setArgsText(e.target.value)} />
      </label>
      <div className="actions">
        <button type="button" className="primary" disabled={busy} onClick={runTest}>立即试跑</button>
        <button type="button" onClick={onClose}>关闭</button>
      </div>
      {out && (
        <pre className="hub-testout mono">{out}</pre>
      )}
    </Sheet>
  )
}
