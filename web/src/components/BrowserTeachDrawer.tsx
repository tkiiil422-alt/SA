/**
 * 浏览器多 Profile 隔离档案管理、按站点放行与「示教成技能（Teach-a-Task）」录制抽屉：
 * - 多档案创建/切换/删除（每个档案拥有独立 Cookie、登录态和目录，支持并发运行）
 * - 查看示教录制的脱敏语义步骤，一键编译为技能 SOP、定时浏览器巡检计划或立即重放
 */
import { useCallback, useEffect, useState } from 'react'
import { del, get, post } from '../api'
import { Empty, Sheet, Tabs, confirmAction, toast, useAction } from '../ui'
import '../styles/boost-features.css'

export interface BrowserProfileView {
  id: string
  name: string
  description: string
  dirName?: string
  profileDirName?: string
  color?: string
  isDefault?: boolean
  builtin?: boolean
}

export interface BrowserSiteGrantView {
  origin: string
  source?: string
  label?: string
  grantedAt?: string
}

export interface RecordedStepView {
  index?: number
  seq?: number
  kind: 'open' | 'navigate' | 'click' | 'type' | 'press' | 'key' | 'scroll' | 'select' | 'switch_tab' | 'hover' | 'wait' | 'upload'
  url?: string
  target?: {
    ariaLabel?: string
    text?: string
    placeholder?: string
    role?: string
    tag?: string
  }
  text?: string
  key?: string
  option?: string
  tabIndex?: number
  redacted?: boolean
  pauseForHuman?: boolean
}

export interface BrowserRecordingView {
  id: string
  sessionId: string
  title: string
  description: string
  startUrl?: string
  steps: RecordedStepView[]
  skillId?: string | null
  scheduleId?: string | null
  createdAt: string
}

export function BrowserTeachDrawer({
  sessionId,
  selectedProfileId,
  onSelectProfile,
  initialSteps,
  initialStartUrl,
  initialTab = 'recordings',
  onClose,
}: {
  sessionId: string
  selectedProfileId: string
  onSelectProfile: (profileId: string) => void
  initialSteps?: RecordedStepView[]
  initialStartUrl?: string
  initialTab?: 'profiles' | 'recordings'
  onClose: () => void
}) {
  const [tab, setTab] = useState<'profiles' | 'recordings'>(initialTab)
  const [profiles, setProfiles] = useState<BrowserProfileView[]>([])
  const [recordings, setRecordings] = useState<BrowserRecordingView[]>([])
  const [siteGrants, setSiteGrants] = useState<BrowserSiteGrantView[]>([])

  // 新建 Profile 表单
  const [pName, setPName] = useState('')
  const [pDesc, setPDesc] = useState('')
  const [pSites, setPSites] = useState('')
  const [grantHost, setGrantHost] = useState('')

  // 刚结束的录制待保存表单
  const [draftSteps, setDraftSteps] = useState<RecordedStepView[]>(initialSteps ?? [])
  const [recTitle, setRecTitle] = useState('')
  const [recDesc, setRecDesc] = useState('')
  const [cronInput, setCronInput] = useState('0 9 * * *')

  const { busy, run } = useAction()

  const loadAll = useCallback(async () => {
    const [pRes, sRes, rRes] = await Promise.all([
      get<{ items?: BrowserProfileView[] }>('api/browser/profiles').catch(() => ({ items: [] })),
      get<{ grants?: BrowserSiteGrantView[] }>('api/browser/sites').catch(() => ({ grants: [] })),
      get<{ items?: BrowserRecordingView[] }>('api/browser/recordings').catch(() => ({ items: [] })),
    ])
    setProfiles(pRes?.items ?? [])
    setSiteGrants(sRes?.grants ?? [])
    setRecordings(rRes?.items ?? [])
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const createProfile = () => {
    if (!pName.trim()) { toast('请输入档案名称', true); return }
    const sitesToGrant = pSites.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean)
    run(async () => {
      const res = await post<{ item?: BrowserProfileView }>('api/browser/profiles', {
        name: pName.trim(),
        ...(pDesc.trim() ? { description: pDesc.trim() } : {}),
      })
      for (const origin of sitesToGrant) {
        await post('api/browser/sites', { origin, source: 'console', label: pName.trim() }).catch(() => {})
      }
      setPName('')
      setPDesc('')
      setPSites('')
      if (res?.item?.id) onSelectProfile(res.item.id)
      await loadAll()
    }, '已创建独立浏览器档案并切换')
  }

  const removeProfile = async (p: BrowserProfileView) => {
    if (!(await confirmAction(`确认删除档案「${p.name}」吗？`, { title: '删除浏览器档案', danger: true, okLabel: '删除' }))) return
    run(async () => {
      await del(`api/browser/profiles/${encodeURIComponent(p.id)}`)
      if (selectedProfileId === p.id) onSelectProfile('default')
      await loadAll()
    }, '已删除档案')
  }

  const allowSite = () => {
    const raw = grantHost.trim()
    if (!raw) return
    const origin = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    run(async () => {
      await post('api/browser/sites', { origin, source: 'console' })
      setGrantHost('')
      await loadAll()
    }, '已按站点放行')
  }

  const revokeSite = (origin: string) => {
    run(async () => {
      await del(`api/browser/sites?origin=${encodeURIComponent(origin)}`)
      await loadAll()
    }, `已撤销放行 ${origin}`)
  }

  const saveDraftRecording = () => {
    if (!recTitle.trim() || draftSteps.length === 0) {
      toast('请填写流程标题且至少包含 1 个录制步骤', true)
      return
    }
    run(async () => {
      await post('api/browser/recordings', {
        sessionId,
        title: recTitle.trim(),
        description: recDesc.trim(),
        ...(initialStartUrl ? { startUrl: initialStartUrl } : {}),
        steps: draftSteps,
      })
      setDraftSteps([])
      setRecTitle('')
      setRecDesc('')
      await loadAll()
    }, '已保存示教录制流程')
  }

  const compileToSkill = (rec: BrowserRecordingView) => {
    run(async () => {
      await post(`api/browser/recordings/${encodeURIComponent(rec.id)}/to-skill`, { name: rec.title })
      await loadAll()
    }, `已将「${rec.title}」编译为可复用技能 SOP`)
  }

  const compileToSchedule = (rec: BrowserRecordingView) => {
    run(async () => {
      await post(`api/browser/recordings/${encodeURIComponent(rec.id)}/to-schedule`, {
        name: `定时重放：${rec.title}`,
        triggerKind: 'cron',
        cronExpr: cronInput.trim() || '0 9 * * *',
      })
      await loadAll()
    }, `已为「${rec.title}」创建定时浏览器巡检计划`)
  }

  const replayNow = (rec: BrowserRecordingView) => {
    run(async () => {
      await post(`api/browser/recordings/${encodeURIComponent(rec.id)}/replay`, { sessionId })
    }, `已触发重放「${rec.title}」`)
  }

  const deleteRecording = async (rec: BrowserRecordingView) => {
    if (!(await confirmAction(`删除示教流程「${rec.title}」？`, { title: '删除示教录制', danger: true, okLabel: '删除' }))) return
    run(async () => {
      await del(`api/browser/recordings/${encodeURIComponent(rec.id)}`)
      await loadAll()
    }, '已删除示教录制')
  }

  return (
    <Sheet title="浏览器多档案与示教成技能（Teach-a-Task）" onClose={onClose} wide>
      <Tabs
        value={tab}
        onChange={v => setTab(v === 'profiles' ? 'profiles' : 'recordings')}
        items={[
          ['recordings', `示教录制与重放 (${recordings.length})`],
          ['profiles', `多账号隔离档案 (${profiles.length || 1})`],
        ]}
      />

      {tab === 'recordings' && (
        <div style={{ marginTop: 12 }}>
          {draftSteps.length > 0 && (
            <div className="boost-card" style={{ marginBottom: 12, borderColor: 'var(--accent, #0f8a68)' }}>
              <div className="boost-card__head">
                <b>刚录制的操作流（{draftSteps.length} 步，密码与验证码已自动脱敏）</b>
                <span className="boost-badge" data-tone="ok">待保存</span>
              </div>
              <div className="teach-steps">
                {draftSteps.map((s, idx) => {
                  const stepNo = s.index ?? s.seq ?? idx + 1
                  return (
                    <div key={stepNo} className="teach-step">
                      <span>
                        <b>#{stepNo} {s.kind}</b>{' '}
                        {s.target?.ariaLabel || s.target?.text || s.target?.placeholder || s.url || s.key || (typeof s.tabIndex === 'number' ? `标签 #${s.tabIndex}` : '')}
                        {s.redacted ? ' [敏感输入已脱敏·重放时交还人工]' : s.option ? ` → 选择「${s.option}」` : s.text ? ` → "${s.text}"` : ''}
                      </span>
                      {s.pauseForHuman && <span className="boost-badge" data-tone="warn">人工接管点</span>}
                    </div>
                  )
                })}
              </div>
              <div className="grid2">
                <label className="field">
                  <span>流程标题</span>
                  <input value={recTitle} onChange={e => setRecTitle(e.target.value)} placeholder="例如：每日下载财务对账单" />
                </label>
                <label className="field">
                  <span>说明（可选）</span>
                  <input value={recDesc} onChange={e => setRecDesc(e.target.value)} placeholder="描述完成后的期望结果" />
                </label>
              </div>
              <div className="actions">
                <button type="button" className="primary small" disabled={busy} onClick={saveDraftRecording}>保存示教流程</button>
                <button type="button" className="ghost small" onClick={() => setDraftSteps([])}>丢弃本次录制</button>
              </div>
            </div>
          )}

          <div className="boost-nlbox" style={{ marginBottom: 10 }}>
            <span className="meta">一键转为定时巡检时默认 Cron：</span>
            <input className="mono" style={{ maxWidth: 160 }} value={cronInput} onChange={e => setCronInput(e.target.value)} aria-label="默认巡检 Cron" />
          </div>

          {recordings.length === 0 ? (
            <Empty>
              尚未保存任何示教流程。在人工接管打开远程画面后，点击顶栏「🔴 示教录制」操作一遍，系统会自动录制脱敏语义步骤并支持一键编译为技能或定时巡检。
            </Empty>
          ) : (
            <div className="boost-grid">
              {recordings.map(rec => (
                <div key={rec.id} className="boost-card">
                  <div className="boost-card__head">
                    <b>{rec.title}</b>
                    <span className="boost-badge">{rec.steps.length} 步</span>
                  </div>
                  <p className="boost-card__desc">{rec.description || rec.startUrl || '语义化脱敏浏览器操作流'}</p>
                  <div className="meta">
                    {rec.skillId && <span>✅ 已生成技能 </span>}
                    {rec.scheduleId && <span>⏰ 已关联定时任务</span>}
                  </div>
                  <div className="boost-card__foot">
                    <button type="button" className="primary small" disabled={busy} onClick={() => compileToSkill(rec)}>编译为技能</button>
                    <button type="button" className="small" disabled={busy} onClick={() => compileToSchedule(rec)}>生成定时巡检</button>
                    <button type="button" className="ghost small" disabled={busy} onClick={() => replayNow(rec)}>立即重放</button>
                    <button type="button" className="ghost small danger" disabled={busy} onClick={() => void deleteRecording(rec)}>删除</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'profiles' && (
        <div style={{ marginTop: 12 }}>
          <p className="meta">
            不同浏览器档案拥有完全隔离的持久化目录与登录态，可让多个会话同时并行运行不同账号的浏览器任务；也可在 Chrome 协同扩展中一键同步站点白名单。
          </p>
          <div className="boost-grid">
            {(profiles.length > 0 ? profiles : [{
              id: 'default',
              name: '默认个人档案',
              description: '主工作浏览器配置',
              dirName: 'browser-personal-v1',
              color: '#0f8a68',
              isDefault: true,
            }]).map(p => {
              const active = (selectedProfileId || 'default') === p.id
              const dirLabel = p.dirName || p.profileDirName || p.id
              const isDefaultProfile = Boolean(p.isDefault || p.builtin || p.id === 'default')
              return (
                <div key={p.id} className="boost-card" style={active ? { borderColor: 'var(--accent, #0f8a68)' } : undefined}>
                  <div className="boost-card__head">
                    <b>{p.name}</b>
                    <span className="boost-badge" data-tone={active ? 'ok' : undefined}>{active ? '当前选用' : p.id}</span>
                  </div>
                  <p className="boost-card__desc">{p.description || `独立目录：${dirLabel}`}</p>
                  <div className="boost-card__foot">
                    <button type="button" className={active ? 'ghost small' : 'primary small'} onClick={() => { onSelectProfile(p.id); toast(`已切换至档案「${p.name}」`) }}>
                      {active ? '已选中' : '切换到此档案'}
                    </button>
                    {!isDefaultProfile && (
                      <button type="button" className="ghost small danger" disabled={busy} onClick={() => void removeProfile(p)}>删除</button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="boost-card" style={{ marginTop: 12 }}>
            <b>＋ 新建独立隔离档案</b>
            <div className="grid2">
              <label className="field">
                <span>档案名称</span>
                <input value={pName} onChange={e => setPName(e.target.value)} placeholder="例如：运营主号 / 财务专户" />
              </label>
              <label className="field">
                <span>用途备注（可选）</span>
                <input value={pDesc} onChange={e => setPDesc(e.target.value)} placeholder="与个人账号隔离 Cookie" />
              </label>
            </div>
            <label className="field">
              <span>专属允许访问站点（每行或逗号分隔，可选）</span>
              <input value={pSites} onChange={e => setPSites(e.target.value)} placeholder="https://console.example.com, https://erp.example.com" />
            </label>
            <div className="actions">
              <button type="button" className="primary small" disabled={busy} onClick={createProfile}>创建独立档案</button>
            </div>
          </div>

          <div className="boost-card" style={{ marginTop: 12 }}>
            <b>按站点一键动态放行（与 Chrome 协同扩展共享）</b>
            <div className="boost-nlbox">
              <input value={grantHost} onChange={e => setGrantHost(e.target.value)} placeholder="输入域名，例如 portal.example.com" />
              <button type="button" className="small primary" disabled={busy || !grantHost.trim()} onClick={allowSite}>放行站点</button>
            </div>
            {siteGrants.length > 0 && (
              <div className="actions" style={{ marginTop: 6 }}>
                {siteGrants.map(g => (
                  <span key={g.origin} className="boost-badge" data-tone="ok">
                    {g.origin}{g.label ? ` (${g.label})` : ''}
                    <button
                      type="button"
                      className="ghost small"
                      style={{ marginLeft: 4, padding: '0 4px' }}
                      aria-label={`撤销 ${g.origin}`}
                      disabled={busy}
                      onClick={() => revokeSite(g.origin)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </Sheet>
  )
}
