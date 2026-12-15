/**
 * 主动定时与条件巡检调度页面（#/schedules）。
 */
import { useEffect, useState } from 'react'
import { del, get, post, put } from './api'
import { usePoll } from './hooks'
import './styles/scheduler-agenda.css'
import { GithubReviewInbox } from './components/GithubReviewInbox'
import { TeamStudio } from './components/TeamStudio'
import { Empty, Sheet, confirmAction, toast, useAction } from './ui'
import type {
  ScheduleActionKind,
  ScheduleListResponse,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTriggerKind,
} from '../../src/shared/api-types.ts'

const ACTION_LABEL: Record<ScheduleActionKind, string> = {
  director_prompt: '助手巡检',
  dispatch_ticket: '自动派发工单',
  http_watch: 'HTTP 轻量监控',
  browser_routine: '定时浏览器巡检',
}

const STATUS_LABEL: Record<ScheduleRecord['lastStatus'], string> = {
  never: '尚未运行',
  running: '运行中',
  ok: '正常',
  skipped: '已跳过',
  changed: '触发变更/告警',
  error: '失败',
}

const DISPATCH_LABEL: Record<ScheduleRunRecord['dispatchStatus'], string> = {
  pending: '待派发',
  dispatched: '已派发',
  skipped: '已跳过',
  failed: '派发失败',
}
const EXEC_LABEL: Record<ScheduleRunRecord['executionStatus'], string> = {
  pending: '待执行',
  running: '执行中',
  succeeded: '已执行(成功)',
  failed: '执行失败',
  skipped: '已跳过',
}
const ACCEPT_LABEL: Record<ScheduleRunRecord['acceptanceStatus'], string> = {
  not_required: '无需验收',
  pending: '待验收',
  passed: '已验收通过',
  failed: '验收未通过',
}

function fmtLocal(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

const VIEWS = { all: '全部', upcoming: '接下来', attention: '需关注', disabled: '已停用' } as const
type AgendaView = keyof typeof VIEWS

function dateValue(value: string | null, fallback: number): number {
  const parsed = value ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

function dueHint(plan: ScheduleRecord, now: number): string {
  if (!plan.enabled) return ''
  const delta = dateValue(plan.nextRunAt, NaN) - now
  if (!Number.isFinite(delta)) return ''
  if (delta <= 0) return '已到计划时间，等待调度更新'
  if (delta < 60_000) return '1 分钟内'
  if (delta < 3_600_000) return Math.ceil(delta / 60_000) + ' 分钟后'
  return ''
}

function agenda(items: ScheduleRecord[], query: string) {
  const needle = query.trim().toLowerCase()
  // Filter display fields only; never search raw actionConfig, credentials or hidden arguments.
  const matches = items.filter(s => !needle || [s.name, s.description, ACTION_LABEL[s.actionKind],
    s.lastStatus === 'running' ? '' : s.lastSummary].some(text => text?.toLowerCase().includes(needle)))
  const byLatest = (a: ScheduleRecord, b: ScheduleRecord) =>
    dateValue(b.lastRunAt, 0) - dateValue(a.lastRunAt, 0) || a.id.localeCompare(b.id)
  const upcoming = matches.filter(s => s.enabled).sort((a, b) =>
    dateValue(a.nextRunAt, Infinity) - dateValue(b.nextRunAt, Infinity) || a.id.localeCompare(b.id))
  const disabled = matches.filter(s => !s.enabled).sort(byLatest)
  const attention = matches.filter(s => s.lastStatus === 'changed' || s.lastStatus === 'error').sort(byLatest)
  return { all: [...upcoming, ...disabled], upcoming, attention, disabled }
}


export function SchedulerPage() {
  const [inboxOpen, setInboxOpen] = useState(false)
  const [teamSheetOpen, setTeamSheetOpen] = useState(false)
  const list = usePoll<ScheduleListResponse>('api/schedules', 10000)
  const [view, setView] = useState<AgendaView>('all')
  const [query, setQuery] = useState('')
  const views = agenda(list.d?.items ?? [], query)
  const now = dateValue(list.d?.now ?? null, Date.now())
  const [editing, setEditing] = useState<Partial<ScheduleRecord> | null>(null)
  const [runsOf, setRunsOf] = useState<{ schedule: ScheduleRecord; runs: ScheduleRunRecord[] } | null>(null)
  const [contractOf, setContractOf] = useState<ScheduleRecord | null>(null)
  const { busy, run } = useAction()

  const toggle = (s: ScheduleRecord) =>
    run(() => put(`api/schedules/${encodeURIComponent(s.id)}`, { enabled: !s.enabled }), s.enabled ? '已暂停计划' : '已启用计划', list.reload)

  const runNow = (s: ScheduleRecord) =>
    run(async () => {
      const res = await post(`api/schedules/${encodeURIComponent(s.id)}/run`, {})
      toast(`调度结果（${STATUS_LABEL[(res.run?.status || 'ok') as ScheduleRecord['lastStatus']] || res.run?.status}）：${res.run?.summary || ''}`)
      list.reload()
    })

  const openRuns = (s: ScheduleRecord) =>
    run(async () => {
      const res = await get<{ items: ScheduleRunRecord[] }>(`api/schedules/${encodeURIComponent(s.id)}/runs?limit=30`)
      setRunsOf({ schedule: s, runs: res.items || [] })
    })

  const remove = async (s: ScheduleRecord) => {
    if (!(await confirmAction(`确定删除定时任务「${s.name}」及其全部运行历史吗？`, { title: '删除定时任务', danger: true, okLabel: '删除' }))) return
    run(() => del(`api/schedules/${encodeURIComponent(s.id)}`), '已删除', list.reload)
  }

  return <div className="page">
    <header className="phead">
      <div>
        <h1>定时与巡检</h1>
        <p className="phead__sub">Cron 定时派单、助手主动巡检、零空耗 Token HTTP 变更监控</p>
      </div>
      <div className="actions">
        <button type="button" onClick={() => setTeamSheetOpen(true)}>✨ 自然语言 / 幕僚长模板</button>
        <button type="button" onClick={() => setInboxOpen(true)}>事件收件箱</button>
        <button className="primary" onClick={() => setEditing({
          name: '',
          description: '',
          enabled: true,
          triggerKind: 'cron',
          cronExpr: '30 8 * * *',
          intervalSec: 300,
          runAt: '',
          actionKind: 'director_prompt',
          actionConfig: { prompt: '', channel: 'web' },
          respectPause: true,
        })}>新建计划</button>
      </div>
    </header>

    {list.err && <div role="alert" className="actions">
      <span>读取计划失败。{list.d && '当前显示上一次读取的数据。'}</span>
      <button type="button" disabled={busy} onClick={() => void list.reload()}>重新加载</button>
    </div>}
    {!list.d && !list.err && <p role="status">正在读取计划…</p>}
    {list.d && (!list.d.items.length
      ? <Empty>还没有配置任何主动定时或巡检任务。点击「新建计划」，或直接告诉助手“每天早 8 点半帮我巡检服务器”。</Empty>
      : <>
        <div className="agenda-tools">
          <div className="seg" role="group" aria-label="计划视图">
            {(Object.keys(VIEWS) as AgendaView[]).map(k => <button type="button" key={k}
              aria-pressed={view === k} onClick={() => setView(k)}>
              {VIEWS[k]} <span>{views[k].length}</span>
            </button>)}
          </div>
          <div className="agenda-search">
            <input className="search" type="search" value={query} aria-label="搜索计划"
              placeholder="搜索名称、说明或最近结果" onChange={e => setQuery(e.target.value)} />
            {query && <button type="button" onClick={() => setQuery('')}>清空搜索</button>}
          </div>
        </div>
        <p className="meta agenda-note">{view === 'attention' ? '最近一次调度有变化或失败的计划，包括已停用计划。'
          : view === 'disabled' ? '包含已暂停和触发后自动停用的单次计划。'
          : '按下次触发时间排列，显示为本机时间。调度状态不代表工单验收结果。'}</p>
        {views[view].length === 0 && <Empty>{query.trim() ? '没有匹配的计划。'
          : view === 'attention' ? '暂无需要关注的变化或失败。'
          : view === 'disabled' ? '暂无已停用的计划。' : '暂无启用中的计划。'}</Empty>}
        <div className="list">
          {views[view].map(s => {
            const hint = dueHint(s, now)
            const stopped = s.triggerKind === 'once' && s.lastRunAt ? '单次已触发' : '已暂停'
            const tone = s.lastStatus === 'error' ? 'bad' : s.lastStatus === 'changed' ? 'human'
              : s.lastStatus === 'running' ? 'run' : undefined
            return <article key={s.id} aria-label={s.name} className="card agenda-plan">
              <div className="agenda-head">
                <div>
                  <h2>{s.name}</h2>
                  <div className="agenda-badges">
                    <span className="pill">{ACTION_LABEL[s.actionKind]}</span>
                    {!s.enabled && <span className="pill">{stopped}</span>}
                    <span className="pill" data-tone={tone}>{STATUS_LABEL[s.lastStatus]}</span>
                  </div>
                </div>
                {s.enabled && <div className="agenda-time">
                  <span className="meta">下次触发</span>
                  <b>{Number.isFinite(dateValue(s.nextRunAt, NaN)) ? fmtLocal(s.nextRunAt) : '未排定'}</b>
                  {hint && <span className="meta">{hint}</span>}
                </div>}
              </div>
              {s.description && <p>{s.description}</p>}
              <p className="meta">
                {s.triggerKind === 'cron' ? `Cron (${s.cronExpr})` : s.triggerKind === 'interval' ? `每 ${s.intervalSec} 秒` : `单次 (${fmtLocal(s.runAt)})`}
                {' · '}累计 {s.runCount} 次，失败 {s.failCount} 次
              </p>
              {s.lastRunAt && <div className="agenda-result">
                <span className="meta">{s.lastStatus === 'running' ? '本次开始' : '最近调度'} · {fmtLocal(s.lastRunAt)}</span>
                {s.lastStatus !== 'running' && s.lastSummary && <span>{s.lastSummary}</span>}
              </div>}
              <div className="actions">
                <button disabled={busy} onClick={() => openRuns(s)}>运行记录</button>
                <button disabled={busy} onClick={() => setContractOf(s)}>任务约定</button>
                <button disabled={busy} onClick={() => setEditing(s)}>编辑</button>
                <button disabled={busy} onClick={() => toggle(s)}>{s.enabled ? '暂停' : '启用'}</button>
                <button disabled={busy} onClick={() => runNow(s)}>立即运行</button>
                <button className="danger" disabled={busy} onClick={() => remove(s)}>删除</button>
              </div>
            </article>
          })}
        </div>
      </>)}

    {inboxOpen && <GithubReviewInbox onClose={() => setInboxOpen(false)} />}
    {teamSheetOpen && (
      <Sheet title="幕僚长主动 Routine 模板与自然语言创建" onClose={() => setTeamSheetOpen(false)} wide>
        <TeamStudio onScheduleCreated={() => { list.reload() }} />
      </Sheet>
    )}
    {editing && <ScheduleEditor initial={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); list.reload() }} />}
    {contractOf && <ScheduleContractSheet schedule={contractOf} onClose={() => setContractOf(null)} />}
    {runsOf && <Sheet title={`运行历史 · ${runsOf.schedule.name}`} onClose={() => setRunsOf(null)}>
      {runsOf.runs.length === 0
        ? <Empty>还没有运行记录。</Empty>
        : <div className="list">
          {runsOf.runs.map(r => <div key={r.id} className="card" style={{ marginBottom: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <div>
                <b>{STATUS_LABEL[r.status]}</b>
                {r.contractVersion ? <span className="pill" style={{ marginLeft: 6 }}>约定 v{r.contractVersion}</span> : null}
              </div>
              <span className="meta">{fmtLocal(r.startedAt)}{r.durationMs !== null ? ` · ${r.durationMs}ms` : ''}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
              <span className="pill">派发：{DISPATCH_LABEL[r.dispatchStatus] || r.dispatchStatus}</span>
              <span className="pill">执行：{EXEC_LABEL[r.executionStatus] || r.executionStatus}</span>
              <span className="pill">验收：{ACCEPT_LABEL[r.acceptanceStatus] || r.acceptanceStatus}</span>
            </div>
            {r.summary && <p style={{ margin: '6px 0 0' }}>{r.summary}</p>}
            {r.error && <p className="formerr" style={{ margin: '4px 0 0' }}>{r.error}</p>}
            {r.ticketId && <p style={{ margin: '4px 0 0' }}><a href={`#/tickets/${encodeURIComponent(r.ticketId)}`}>查看关联工单 {r.ticketId} →</a></p>}
          </div>)}
        </div>}
    </Sheet>}
  </div>
}

function ScheduleEditor({ initial, onClose, onSaved }: { initial: Partial<ScheduleRecord>; onClose: () => void; onSaved: () => void }) {
  const cfg = (initial.actionConfig || {}) as Record<string, any>
  const [name, setName] = useState(initial.name || '')
  const [description, setDescription] = useState(initial.description || '')
  const [enabled, setEnabled] = useState(initial.enabled !== false)
  const [triggerKind, setTriggerKind] = useState<ScheduleTriggerKind>(initial.triggerKind || 'cron')
  const [cronExpr, setCronExpr] = useState(initial.cronExpr || '30 8 * * *')
  const [intervalSec, setIntervalSec] = useState(String(initial.intervalSec || 300))
  const [runAt, setRunAt] = useState(initial.runAt || '')
  const [actionKind, setActionKind] = useState<ScheduleActionKind>(initial.actionKind || 'director_prompt')
  const [prompt, setPrompt] = useState(String(cfg.prompt || ''))
  const [channel, setChannel] = useState(String(cfg.channel || 'web'))
  const [projectId, setProjectId] = useState(String(cfg.projectId || ''))
  const [url, setUrl] = useState(String(cfg.url || ''))
  const [expectStatus, setExpectStatus] = useState(String(cfg.expectStatus ?? 200))
  const [mustContain, setMustContain] = useState(String(cfg.mustContain || ''))
  const [onChangePrompt, setOnChangePrompt] = useState(String(cfg.onChangePrompt || ''))
  const [allowBrowser, setAllowBrowser] = useState(Boolean(cfg.allowBrowser))
  const [browserProfileId, setBrowserProfileId] = useState(String(cfg.profileId || 'default'))
  const [recordingId, setRecordingId] = useState(String(cfg.recordingId || ''))
  const [notifyOnlyOnChange, setNotifyOnlyOnChange] = useState(Boolean(cfg.notifyOnlyOnChange))
  const [respectPause, setRespectPause] = useState(initial.respectPause !== false)
  const [preview, setPreview] = useState<{ times?: string[]; err?: string }>({})
  const { busy, run } = useAction()

  useEffect(() => {
    if (triggerKind !== 'cron' || !cronExpr.trim()) { setPreview({}); return }
    const t = window.setTimeout(() => {
      post('api/schedules/preview-cron', { expr: cronExpr.trim(), count: 5 })
        .then(r => setPreview({ times: r.times || [] }))
        .catch(e => setPreview({ err: e.message || 'Cron 格式有误' }))
    }, 280)
    return () => window.clearTimeout(t)
  }, [triggerKind, cronExpr])

  const save = () => {
    if (!name.trim()) { toast('请填写计划名称', true); return }
    let actionConfig: Record<string, unknown> = {}
    if (actionKind === 'director_prompt') {
      if (!prompt.trim()) { toast('请填写巡检指令', true); return }
      actionConfig = { prompt: prompt.trim(), channel, deliverToWechat: true, ...(allowBrowser ? { allowBrowser: true } : {}) }
    } else if (actionKind === 'dispatch_ticket') {
      if (!prompt.trim()) { toast('请填写派单任务说明', true); return }
      actionConfig = { prompt: prompt.trim(), ...(projectId.trim() ? { projectId: projectId.trim() } : {}) }
    } else if (actionKind === 'browser_routine') {
      if (!url.trim() && !recordingId.trim()) { toast('请填写目标网页 URL 或示教录制 ID', true); return }
      actionConfig = {
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(recordingId.trim() ? { recordingId: recordingId.trim() } : {}),
        profileId: browserProfileId.trim() || 'default',
        notifyOnlyOnChange,
        channel,
        deliverToWechat: true,
      }
    } else {
      if (!url.trim()) { toast('请填写要监控的 URL', true); return }
      actionConfig = {
        url: url.trim(),
        expectStatus: Number(expectStatus) || 200,
        detectChange: true,
        ...(mustContain.trim() ? { mustContain: mustContain.trim() } : {}),
        ...(onChangePrompt.trim() ? { onChangePrompt: onChangePrompt.trim() } : {}),
      }
    }

    const body = {
      name: name.trim(),
      description: description.trim(),
      enabled,
      triggerKind,
      cronExpr: triggerKind === 'cron' ? cronExpr.trim() : null,
      intervalSec: triggerKind === 'interval' ? Math.max(30, Number(intervalSec) || 300) : null,
      runAt: triggerKind === 'once' ? runAt.trim() : null,
      actionKind,
      actionConfig,
      respectPause,
    }
    run(
      () => initial.id ? put(`api/schedules/${encodeURIComponent(initial.id)}`, body) : post('api/schedules', body),
      initial.id ? '计划已更新' : '计划已创建',
      onSaved,
    )
  }

  return <Sheet title={initial.id ? '编辑定时/巡检计划' : '新建定时/巡检计划'} onClose={onClose}>
    <label className="field"><span>计划名称</span><input value={name} onChange={e => setName(e.target.value)} placeholder="例如：每日 08:30 主机与账单巡检" /></label>
    <label className="field"><span>备注说明（可选）</span><input value={description} onChange={e => setDescription(e.target.value)} placeholder="简述该定时任务的用途" /></label>

    <div className="grid2">
      <label className="field"><span>触发方式</span>
        <select value={triggerKind} onChange={e => setTriggerKind(e.target.value as ScheduleTriggerKind)}>
          <option value="cron">Cron 表达式</option>
          <option value="interval">固定间隔</option>
          <option value="once">单次定时</option>
        </select>
      </label>
      <label className="field"><span>执行动作</span>
        <select value={actionKind} onChange={e => setActionKind(e.target.value as ScheduleActionKind)}>
          <option value="director_prompt">助手巡检</option>
          <option value="browser_routine">定时浏览器巡检（无人值守）</option>
          <option value="dispatch_ticket">自动派发工单</option>
          <option value="http_watch">HTTP 零 Token 监控</option>
        </select>
      </label>
    </div>

    {triggerKind === 'cron' && <div className="field">
      <span>5 段 Cron（分 时 日 月 周，支持 @daily / @hourly）</span>
      <input value={cronExpr} onChange={e => setCronExpr(e.target.value)} placeholder="30 8 * * *" />
      {preview.err && <p className="formerr" style={{ margin: '4px 0 0' }}>{preview.err}</p>}
      {preview.times && preview.times.length > 0 && <p className="meta" style={{ margin: '4px 0 0' }}>
        接下来触发：{preview.times.slice(0, 3).map(fmtLocal).join(' ｜ ')}
      </p>}
    </div>}
    {triggerKind === 'interval' && <label className="field"><span>间隔秒数（最小 30 秒）</span><input type="number" min={30} value={intervalSec} onChange={e => setIntervalSec(e.target.value)} /></label>}
    {triggerKind === 'once' && <label className="field"><span>执行时间（ISO，如 2026-11-23T09:00:00+08:00）</span><input value={runAt} onChange={e => setRunAt(e.target.value)} /></label>}

    {actionKind === 'director_prompt' && <>
      <label className="field"><span>GY 智能体巡检指令</span><textarea rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="检查主机磁盘、Podman 状态、昨日花费和未处理工单，如有异常立即汇报。" /></label>
      <label className="field"><span>汇报会话频道</span>
        <select value={channel} onChange={e => setChannel(e.target.value)}>
          <option value="web">控制台会话</option>
          <option value="wechat">微信会话（推送）</option>
          <option value="feishu">飞书会话（推送）</option>
        </select>
      </label>
      <label className="check" style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={allowBrowser} onChange={e => setAllowBrowser(e.target.checked)} />
        <span>允许此定时巡检受控调用个人浏览器（访问白名单站点）</span>
      </label>
    </>}

    {actionKind === 'browser_routine' && <>
      <label className="field"><span>巡检目标网页 URL</span><input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://console.example.com/dashboard" /></label>
      <div className="grid2">
        <label className="field"><span>浏览器独立档案 ID（Profile）</span><input className="mono" value={browserProfileId} onChange={e => setBrowserProfileId(e.target.value)} placeholder="default" /></label>
        <label className="field"><span>绑定示教录制流程 ID（可选）</span><input className="mono" value={recordingId} onChange={e => setRecordingId(e.target.value)} placeholder="rec_...（留空则直接打开 URL 巡检）" /></label>
      </div>
      <label className="field"><span>页面巡检汇总指令（可选）</span><textarea rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="打开页面后提取关键指标，若有异常或新增待办请整理摘要推送给我。" /></label>
      <label className="check" style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={notifyOnlyOnChange} onChange={e => setNotifyOnlyOnChange(e.target.checked)} />
        <span>仅在页面内容指纹发生变更或需人工接管时推送告警（无变化静默）</span>
      </label>
    </>}

    {actionKind === 'dispatch_ticket' && <>
      <label className="field"><span>派单任务说明</span><textarea rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="写清楚要执行者完成的具体工作和交付物…" /></label>
      <label className="field"><span>绑定项目 ID（可选）</span><input value={projectId} onChange={e => setProjectId(e.target.value)} placeholder="p_..." /></label>
    </>}

    {actionKind === 'http_watch' && <>
      <label className="field"><span>监控目标 URL</span><input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://example.com/health" /></label>
      <div className="grid2">
        <label className="field"><span>期望状态码</span><input type="number" value={expectStatus} onChange={e => setExpectStatus(e.target.value)} /></label>
        <label className="field"><span>必须包含关键词（可选）</span><input value={mustContain} onChange={e => setMustContain(e.target.value)} placeholder="ok" /></label>
      </div>
      <label className="field"><span>发生变更或异常时的自动处理指令（留空则仅推送告警，0 Token 消耗）</span>
        <textarea rows={3} value={onChangePrompt} onChange={e => setOnChangePrompt(e.target.value)} placeholder="可选：例如自动分析变更内容并总结发给我" />
      </label>
    </>}

    <div className="fx fx-wrap" style={{ gap: '4px 18px', margin: '8px 0 14px' }}>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /><span>启用</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={respectPause} onChange={e => setRespectPause(e.target.checked)} /><span>全局暂停接单时自动跳过</span>
      </label>
    </div>

    <div className="actions">
      <button onClick={onClose}>取消</button>
      <button className="primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存'}</button>
    </div>
  </Sheet>
}

function ScheduleContractSheet({ schedule, onClose }: { schedule: ScheduleRecord; onClose: () => void }) {
  const [data, setData] = useState<{ item: any; versions: any[] } | null>(null)
  const [missing, setMissing] = useState(false)
  const [scope, setScope] = useState<'project' | 'preference' | 'once'>('project')
  const [reason, setReason] = useState('')
  const [addCrit, setAddCrit] = useState('')
  const [goalOverride, setGoalOverride] = useState('')
  const { busy, run } = useAction()

  const load = () => {
    get<any>(`api/contracts/schedule/${encodeURIComponent(schedule.id)}`)
      .then(res => { setData(res); setMissing(false) })
      .catch(() => { setData(null); setMissing(true) })
  }
  useEffect(() => { load() }, [schedule.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const submitAmend = () => {
    if (!reason.trim()) { toast('请填写修订原因或最新口径要求', true); return }
    const addCriteria = addCrit.split(/\n+/).map(s => s.trim()).filter(Boolean)
    run(async () => {
      if (missing) {
        await put(`api/contracts/schedule/${encodeURIComponent(schedule.id)}`, {
          goal: goalOverride.trim() || String((schedule.actionConfig as any)?.prompt || schedule.name),
          criteria: addCriteria,
          amendmentScope: scope,
          amendmentReason: reason.trim(),
        })
      } else {
        await post(`api/contracts/schedule/${encodeURIComponent(schedule.id)}/amend`, {
          scope,
          reason: reason.trim(),
          ...(goalOverride.trim() ? { goal: goalOverride.trim() } : {}),
          ...(addCriteria.length ? { addCriteria } : {}),
        })
      }
      setReason('')
      setAddCrit('')
      setGoalOverride('')
      load()
    }, '任务约定已升级并保留历史版本口径')
  }

  const cur = data?.item
  return <Sheet title={`任务约定 · ${schedule.name}`} onClose={onClose}>
    {cur ? <>
      <div className="card" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <b>当前生效版本：v{cur.version}</b>
          <span className="pill">{cur.amendmentScope === 'preference' ? '长期偏好' : cur.amendmentScope === 'project' ? '后续周期生效' : '单次约定'}</span>
        </div>
        <p style={{ margin: '8px 0 6px' }}><b>目标：</b>{cur.goal}</p>
        {cur.criteria?.length ? <div style={{ marginTop: 6 }}>
          <b>逐项验收条件：</b>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {cur.criteria.map((c: any) => <li key={c.id}>{c.text} {c.required ? <span className="meta">(必选)</span> : <span className="meta">(可选)</span>}</li>)}
          </ul>
        </div> : null}
        {cur.amendmentReason ? <p className="meta" style={{ margin: '8px 0 0' }}>最近修订说明：{cur.amendmentReason}</p> : null}
      </div>

      {data?.versions && data.versions.length > 1 && <details style={{ marginBottom: 12 }}>
        <summary>历史口径版本（共 {data.versions.length} 版，历史周报保留当时依据）</summary>
        <div className="list" style={{ marginTop: 8 }}>
          {data.versions.map((v: any) => <div key={v.version} className="card" style={{ marginBottom: 6 }}>
            <b>v{v.version}</b> <span className="meta">· {v.amendmentScope} · {fmtLocal(v.createdAt)}</span>
            <p style={{ margin: '4px 0 0' }}>{v.goal}</p>
            {v.amendmentReason && <p className="meta" style={{ margin: '2px 0 0' }}>原因：{v.amendmentReason}</p>}
          </div>)}
        </div>
      </details>}
    </> : missing ? <p className="meta">该定时计划尚未建立显式约定，首次运行或提交下方表单时会自动生成 v1 版本。</p> : <p className="meta">加载中…</p>}

    <div className="card">
      <b>修订后续口径（旧记录保留当时口径，下周期自动生效）</b>
      <label className="field" style={{ marginTop: 8 }}><span>生效范围</span>
        <select value={scope} onChange={e => setScope(e.target.value as 'project' | 'preference' | 'once')}>
          <option value="project">后续周期自动沿用（推荐）</option>
          <option value="preference">写入我的长期偏好（跨任务生效）</option>
          <option value="once">仅本次临时调整</option>
        </select>
      </label>
      <label className="field"><span>修订说明（必填）</span>
        <input value={reason} onChange={e => setReason(e.target.value)} placeholder="例如：以后按付款日期统计，金额严格保留两位小数" />
      </label>
      <label className="field"><span>追加验收条件（每行一条，可选）</span>
        <textarea rows={3} value={addCrit} onChange={e => setAddCrit(e.target.value)} placeholder="统计口径必须按付款日期 paid_at&#10;金额字段严格保留两位小数" />
      </label>
      <label className="field"><span>更新目标描述（留空沿用原目标）</span>
        <input value={goalOverride} onChange={e => setGoalOverride(e.target.value)} placeholder="可选：更新总体目标描述" />
      </label>
      <div className="actions" style={{ marginTop: 10 }}>
        <button onClick={onClose}>关闭</button>
        <button className="primary" disabled={busy} onClick={submitAmend}>{busy ? '保存中…' : '保存新版本口径'}</button>
      </div>
    </div>
  </Sheet>
}
