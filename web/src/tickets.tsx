/**
 * 任务域核心页面（懒加载分片）：
 * - 今日调度概览（#/today）
 * - 全部任务列表与批量管理（#/tickets）
 * - 任务完整详情、实时步骤时间线、工作区文件浏览、代码审查、会商与模型/密钥操作（#/tickets/:id）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { API, del, get, post, put } from './api'
import { receiptGap, TicketReceiptNext } from './components/TicketReceiptNext'
import { RunnerModelSelect } from './components/RunnerModelSelect'
import { useDisabledPlugins } from './components/AppShell'
import { GoalCard, GoalSheet } from './goal'
import { ago, money, usePoll } from './hooks'
import { Icon } from './icons'
import { CouncilDetail } from './pages'
import { ContractCard, DeliveryReceiptCard, TicketDiffReviewPanel } from './ticket-review'
import { Empty, Loading, Markdown, Sheet, Tabs, bytes, confirmAction, promptAction, toast, useAction } from './ui'
import { clock, secondsSince, useLive, useTick, type RunningStep } from './useLive'
import { useSteps, type Step } from './useSteps'

const STATUS_WORD: Record<string, string> = { completed: '已完成', stopped: '已停止', failed: '失败', abandoned: '已放弃' }
const THINKING_LABEL: Record<string, string> = {
  off: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极限',
}
const PERMISSION_LABEL: Record<string, string> = {
  plan: '仅规划只读',
  manual: '谨慎受限',
  acceptEdits: '自动编辑',
  auto: '智能全自动',
  dontAsk: '非交互免确认',
  bypassPermissions: '⚡ 完全权限',
}
/** 放宽今日面板静默提醒阈值至 30 分钟，避免几十上百分钟长耗时任务在 5 分钟时误标停滞。 */
const STALL_SEC = 1800
const TOOL_WORD: Record<string, string> = {
  bash: '命令', exec: '执行命令', shell: '终端命令', read: '读文件', read_file: '读文件',
  write: '写文件', write_file: '写文件', edit: '改文件', edit_file: '改文件',
  grep: '检索内容', glob: '查找文件', find: '查找文件', ls: '列目录',
  subagent: '协作', say: '回复', think: '推理', turn: '节点', goal: '目标',
  web_search: '联网搜索', web_fetch: '抓取网页', test: '测试', git: '版本操作', mcp: '外部工具',
  browser_open: '打开网页', browser_observe: '观察页面', browser_click: '点击元素', browser_type: '输入内容',
}
const KIND_WORD: Record<string, string> = { say: '回复', think: '推理', turn: '节点', goal: '目标', web_search: '联网搜索', web_fetch: '抓取网页', tool: '工具' }
const TOOL_LABEL: Record<string, string> = { ...TOOL_WORD }
const AGENT_WORD: Record<string, string> = { queued: '排队', running: '进行中', done: '完成', failed: '失败', stopped: '中断' }
const ROLE_NAME: Record<string, string> = { scout: '侦察', planner: '规划', reviewer: '审查', advisor: '顾问', helper: '帮手' }
const WEEK = '日一二三四五六'
const SHOW_STEPS = 10

const dateLine = () => { const d = new Date(); return `${d.getMonth() + 1} 月 ${d.getDate()} 日，星期${WEEK[d.getDay()]}` }
const agoSec = (s: number) => s < 60 ? `${Math.floor(s)} 秒前` : `${Math.floor(s / 60)} 分钟前`
const toneOf = (t: any) => t.needsPerson ? 'human' : t.status === 'ended' ? (t.outcome === 'failed' ? 'bad' : t.outcome === 'completed' ? 'done' : 'stop') : 'run'

type AgentView = { role: string; name?: string; model?: string; state: string }
const roleName = (a: AgentView): string => a.name || ROLE_NAME[a.role] || a.role
const agentState = (a: AgentView, stepStatus: string): string => stepStatus !== 'running' && a.state === 'running' ? 'stopped' : a.state

function useModelNames(): (model?: string) => string {
  const { d } = usePoll<any>('api/models', 600000)
  return useMemo(() => {
    const names = new Map<string, string>()
    for (const m of d?.items || []) {
      const ref = String(m.ref || '')
      const id = ref.slice(ref.indexOf('/') + 1)
      const name = String(m.label || '').split(' · ')[0]!.trim() || id
      if (!ref || !name) continue
      names.set(ref, name)
      if (!names.has(id)) names.set(id, name)
    }
    return (model?: string) => {
      if (!model) return ''
      const ref = model.replace(/^sa-/, '')
      const id = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref
      return names.get(ref) || names.get(id) || id
    }
  }, [d])
}

function Mark({ tone }: { tone: string }) {
  return (
    <span className="smark" data-tone={tone} aria-hidden="true">
      {tone === 'done'
        ? <Icon name="check" size={13} stroke={2.6} />
        : tone === 'bad'
          ? <Icon name="x" size={12} stroke={2.6} />
          : tone === 'stop'
            ? <Icon name="pause" size={11} stroke={2.6} />
            : tone === 'human'
              ? '?'
              : null}
    </span>
  )
}

function Row({ t, step, pick }: { t: any; step?: string; pick?: { on: boolean; toggle: () => void } }) {
  const tone = toneOf(t)
  const word = t.needsPerson ? '等你' : t.status === 'ended' ? (STATUS_WORD[t.outcome] || '已结束') : (t.stageLabel || '进行中')
  const body = (
    <>
      <Mark tone={tone} />
      <span className="tk__main">
        <b>{t.title}</b>
        {t.needsPerson && t.question ? <span className="q">{t.question}</span> : step ? <span className="step">{step}</span> : null}
      </span>
      <span className="tk__side">
        <span className="tk__word">{word}</span>
        <span className="tk__ago mono">{ago(t.updatedAt)}{t.costUsd > 0 ? ` · ${money(t.costUsd)}` : ''}</span>
      </span>
    </>
  )
  if (pick) return <label className="row tk pickrow" data-tone={tone}><input type="checkbox" checked={pick.on} onChange={pick.toggle} aria-label={`选择 ${t.title}`} />{body}</label>
  return <a className="row tk" data-tone={tone} href={`#/tickets/${encodeURIComponent(t.id)}`}>{body}</a>
}

function QuickReply({ id, placeholder }: { id: string; placeholder: string }) {
  const [text, setText] = useState('')
  const { busy, run } = useAction()
  const send = () => run(() => post(`api/tickets/${encodeURIComponent(id)}/reply`, { text }), '已回复', () => setText(''))
  return (
    <div className="quick">
      <input value={text} onChange={e => setText(e.target.value)} placeholder={placeholder} onKeyDown={e => { if (e.key === 'Enter' && text.trim()) send() }} />
      <button type="button" className="primary small" disabled={busy || !text.trim()} onClick={send}>
        <Icon name="send" size={15} />回复
      </button>
    </div>
  )
}

function Lane({ n, t, step, skew, modelName }: { n: number; t: any; step?: RunningStep; skew: number; modelName: (model?: string) => string }) {
  const starting = !step || step.kind === 'none'
  const idle = secondsSince(step?.at, skew)
  const delegating = !starting && step!.tool === 'subagent' && step!.status === 'running'
  const stalled = !starting && !delegating && idle > STALL_SEC
  const tool = starting ? '' : (step!.tool || step!.kind)
  const note = starting ? '正在启动' : stalled ? `${Math.floor(idle / 60)} 分钟没动静` : step!.status === 'running' ? `这一步 ${clock(step!.at, skew)}` : agoSec(idle)
  const busy = delegating ? (step!.agents || []).filter(a => a.state === 'running') : []
  const who = starting || step!.kind === 'turn' || step!.kind === 'goal' ? ''
    : step!.tool === 'subagent'
      ? busy.length > 1 ? `子代理 ×${busy.length} · ${busy.map(roleName).join('、')}`
        : busy.length === 1 ? `子代理 · ${roleName(busy[0]!)} · ${modelName(busy[0]!.model)}` : '子代理'
      : `主 AI${step!.model ? ` · ${modelName(step!.model)}` : ''}`
  return (
    <a className="lane" data-st={starting ? 'start' : stalled ? 'stall' : 'run'} href={`#/workbench/${encodeURIComponent(t.id)}`}>
      <span className="lane__no mono">{n}</span>
      <span className="lane__main">
        <span className="lane__title">
          {t.goal && <span className="goalchip" data-st={t.goal.status} title="目标：已用轮数 / 上限">目标 {t.goal.rounds}/{t.goal.roundCap}</span>}
          {t.title}
        </span>
        <span className="lane__step">
          {starting ? <span className="sum">还没有记录到步骤</span> : (
            <>
              {who && <span className="who" data-who={step!.tool === 'subagent' ? 'sub' : 'main'} title={who}>{who}</span>}
              {step!.tool !== 'subagent' && <span className="tool">{TOOL_WORD[tool] || tool}</span>}
              <span className={step!.tool === 'subagent' ? 'sum' : 'sum cmd'}>{step!.summary || '（无摘要）'}</span>
            </>
          )}
        </span>
      </span>
      <span className="lane__side">
        <span className="lane__clock mono" title="这张任务已经跑了多久">{clock(step?.since || t.updatedAt, skew)}</span>
        <span className="lane__sub">{note}{t.costUsd > 0 ? ` · ${money(t.costUsd)}` : ''}</span>
      </span>
      <span className="lane__rail" aria-hidden="true" />
    </a>
  )
}

function QuickCommand() {
  const [text, setText] = useState('')
  const { busy, run } = useAction()
  const askDirector = () => {
    const q = text.trim()
    if (!q) { location.hash = '#/director'; return }
    try { sessionStorage.setItem('sa-director-handoff', q) } catch { /* ignore */ }
    setText('')
    location.hash = '#/director'
  }
  const dispatchNow = () => {
    const q = text.trim()
    if (!q) return
    run(async () => {
      const r = await post<any>('api/tickets', { text: q })
      setText('')
      if (r?.ticketId) location.hash = `#/tickets/${encodeURIComponent(r.ticketId)}`
    }, '任务已派发')
  }
  return (
    <section className="cmdbar" aria-label="快捷指令">
      <div className="cmdbar__box">
        <Icon name="director" size={18} />
        <input
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text.trim()) { e.preventDefault(); dispatchNow() }
            else if (e.key === 'Enter' && text.trim()) { e.preventDefault(); askDirector() }
          }}
          placeholder="向 GY 智能体 交代目标，或直接派发工单…"
        />
      </div>
      <div className="cmdbar__acts">
        <button type="button" className="primary" disabled={busy} onClick={askDirector}>
          <Icon name="director" size={15} />交给 GY 智能体
        </button>
        <button type="button" disabled={busy || !text.trim()} onClick={dispatchNow}>
          <Icon name="new" size={15} />直接派单
        </button>
      </div>
    </section>
  )
}

export function Today() {
  const { board: b, err, skew } = useLive()
  const disabledPlugins = useDisabledPlugins()
  useTick()
  const modelName = useModelNames()
  const head = (
    <header className="phead">
      <div>
        <h1>今日概览</h1>
        <p className="phead__sub">{dateLine()}</p>
      </div>
      <div className="actions">
        <a className="btn small" href="#/workbench"><Icon name="workbench" size={14} />多引擎工作台</a>
        <a className="primary small" href="#/new"><Icon name="new" size={14} />发任务</a>
      </div>
    </header>
  )
  if (!b) return <div className="today">{head}{err ? <p className="warn">连不上后台：{err}</p> : <p className="meta">加载中…</p>}</div>
  const steps = new Map<string, RunningStep>(b.runningSteps.map(s => [s.id, s]))
  const need = b.open.filter(t => t.needsPerson)
  const running = b.open.filter(t => !t.needsPerson && steps.has(t.id))
  const queued = b.open.filter(t => !t.needsPerson && !steps.has(t.id))
  const idleSlots = Math.max(0, b.slots.max - running.length)
  const budget = b.usage.dailyBudgetUsd || 0
  const pct = budget > 0 ? Math.min(1, b.usage.todayUsd / budget) : 0
  const link = (id: string) => `#/tickets/${encodeURIComponent(id)}`
  return (
    <div className="today">
      {head}
      {b.paused && <a className="alert" data-lv="warn" href="#/system">接单已暂停，新任务不会被受理。</a>}
      {b.alerts.filter(a => a.text && !(b.paused && /暂停/.test(a.text))).map((a, i) => <a key={i} className="alert" data-lv={a.level} href={a.link || '#/today'}>{a.text}</a>)}

      <QuickCommand />

      <div className="kpi-strip today__kpis" aria-label="今日关键指标">
        <div className="kpi-cell">
          <span>活跃工位</span>
          <b>{running.length}<small className="kpi-den"> / {b.slots.max}</small></b>
          <small>{queued.length > 0 ? `${queued.length} 个排队中` : idleSlots > 0 ? `${idleSlots} 个空闲可用` : '工位已满载'}</small>
        </div>
        <div className={need.length > 0 ? 'kpi-cell is-warn' : 'kpi-cell'}>
          <span>待我拍板</span>
          <b>{need.length}</b>
          <small>{need.length > 0 ? '需要你回答或审批' : '全部顺畅推进'}</small>
        </div>
        <div className="kpi-cell">
          <span>今日花费</span>
          <b>{money(b.usage.todayUsd)}</b>
          <small>{budget > 0 ? `预算上限 ${money(budget)} (${Math.round(pct * 100)}%)` : `${b.usage.todayCalls ?? 0} 次模型调用`}</small>
        </div>
        <div className="kpi-cell">
          <span>今日交付</span>
          <b>{b.tickets.endedToday}</b>
          <small>模型：{b.upstream?.model || '未配置'}</small>
        </div>
      </div>

      <div className="today__grid">
        <div className="today__main">
          {need.length > 0 && (
            <section className="need" aria-label="等你回答">
              <div className="sechead"><h2>等你回答</h2><span className="sechead__note">{need.length} 个任务停下来了</span></div>
              {need.map(t => (
                <div key={t.id} className="needcard">
                  <a className="needcard__title" href={link(t.id)}>{t.title}</a>
                  <p className="needcard__q">{t.question || t.stageLabel || '它停下来等你'}</p>
                  <QuickReply id={t.id} placeholder="直接回答它…" />
                </div>
              ))}
            </section>
          )}

          <section className="board" aria-label="执行工位">
            <div className="sechead"><h2>执行工位</h2><span className="sechead__note">{running.length ? `${running.length} / ${b.slots.max} 运行中` : `${b.slots.max} 个工位待命`}</span></div>
            <div className="lanes">
              {running.map((t, i) => <Lane key={t.id} n={i + 1} t={t} step={steps.get(t.id)} skew={skew} modelName={modelName} />)}
              {Array.from({ length: idleSlots }, (_, i) => (
                <div key={'idle' + i} className="lane" data-st="idle">
                  <span className="lane__no mono">{running.length + i + 1}</span>
                  <span className="lane__main">
                    <span className="lane__title">空闲工位</span>
                    {i === 0 && <span className="lane__step"><span className="sum"><a href="#/new">发一个任务</a> 或使用上方快捷指令启动</span></span>}
                  </span>
                </div>
              ))}
            </div>
            {queued.length > 0 && (
              <p className="queued">
                排队中 {queued.length} 个：
                {queued.slice(0, 3).map((t, i) => <a key={t.id} href={link(t.id)}>{i ? '、' : ''}{t.title}</a>)}
                {queued.length > 3 ? ' 等' : ''}
              </p>
            )}
          </section>

          <section className="ended" aria-label="最近交付">
            <div className="sechead"><h2>最近交付</h2><a className="sechead__note" href="#/tickets">查看全部任务</a></div>
            {b.ended.length ? (
              <ul className="endlist">
                {b.ended.map(t => (
                  <li key={t.id}>
                    <a href={link(t.id)}>
                      <Mark tone={toneOf(t)} />
                      <span className="t">{t.title}</span>
                      <span className="w" data-tone={toneOf(t)}>{STATUS_WORD[t.outcome ?? ''] || '已结束'}</span>
                      <span className="a">{ago(t.updatedAt)}</span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : <Empty>今天还没有结束的任务。</Empty>}
          </section>
        </div>

        <aside className="today__side" aria-label="今日概况">
          <div className="panel">
            <h3>预算与调用</h3>
            <p className="bignum">{money(b.usage.todayUsd)}</p>
            {budget > 0 ? (
              <>
                <div className="meter"><span style={{ width: `${Math.max(2, pct * 100)}%` }} data-lv={pct > 0.9 ? 'error' : pct > 0.7 ? 'warn' : ''} /></div>
                <p className="meta">日上限 {money(budget)} · 已用 {Math.round(pct * 100)}%</p>
              </>
            ) : <p className="meta">未设置每日预算上限</p>}
            <dl className="mini">
              <dt>模型调用</dt><dd>{b.usage.todayCalls ?? 0}</dd>
              <dt>今日结束</dt><dd>{b.tickets.endedToday}</dd>
              <dt>等你回答</dt><dd>{b.tickets.needsPerson}</dd>
            </dl>
          </div>
          <div className="panel">
            <h3>系统脉搏</h3>
            <p className="statline"><i data-ok={!b.paused} /><span>{b.paused ? '已暂停接单' : '正常接单'}</span></p>
            <p className="statline"><i data-ok={b.upstream?.ok !== false} /><span>{b.upstream?.model || '未配置模型'}</span><span className="meta">{b.upstream?.ok === false ? '最近失败' : b.upstream?.provider}</span></p>
            <p className="statline"><i data-ok="true" /><span>工位 {b.slots.used} / {b.slots.max}</span>{b.slots.reservedForPerson ? <span className="meta">为人留 {b.slots.reservedForPerson}</span> : null}</p>
            <div className="panel__links">
              <a className="panel__link" href="#/hub">能力与插件中心<Icon name="chev" size={14} /></a>
              {!disabledPlugins.has('memory-skills') && (
                <a className="panel__link" href="#/memory">记忆与进化<Icon name="chev" size={14} /></a>
              )}
              <a className="panel__link" href="#/system">系统详情与备份<Icon name="chev" size={14} /></a>
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}

export function Tickets() {
  const [f, setF] = useState('all')
  const [q, setQ] = useState('')
  const [qq, setQq] = useState('')
  useEffect(() => { const t = setTimeout(() => setQq(q.trim()), 260); return () => clearTimeout(t) }, [q])
  const [limit, setLimit] = useState(50)
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const { d, err, reload } = usePoll<any>(`api/tickets?status=${f}&limit=${limit}${qq ? `&q=${encodeURIComponent(qq)}` : ''}`)
  const { busy, run } = useAction()
  const items: any[] = d?.items || []
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n })
  const remove = async () => {
    if (!picked.size || !await confirmAction(`删除选中的 ${picked.size} 个任务？会删除记录和工作区文件，花费记录保留；进行中的任务会跳过。`, { title: '批量删除任务', danger: true, okLabel: '删除' })) return
    run(async () => {
      const r = await post('api/tickets/delete', { ids: [...picked], deleteWorkspace: true })
      const skipped = r?.skipped?.length || 0
      toast(`已删除 ${(r?.deleted?.length ?? picked.size - skipped)} 个${skipped ? `，跳过 ${skipped} 个` : ''}`)
    }, undefined, () => { setPicked(new Set()); setPicking(false); reload() })
  }
  return (
    <div className="page ticket-index">
      <header className="phead">
        <div>
          <h1>任务{typeof d?.total === 'number' && <small className="portal-count" aria-label={`当前结果 ${d.total} 项`}>{d.total}</small>}</h1>
        </div>
        <div className="actions">
          <button type="button" className="ghost" onClick={() => { setPicking(!picking); setPicked(new Set()) }}>{picking ? '取消选择' : '批量管理'}</button>
          <a className="primary small" href="#/new"><Icon name="new" size={14} />新建任务</a>
        </div>
      </header>
      <div className="ticket-index__filters">
        <Tabs value={f} onChange={k => { setF(k); setLimit(50) }} items={[['all', '全部'], ['needs-person', '需要我'], ['open', '进行中'], ['ended', '已结束']]} />
        <label className="ticket-index__search">
          <Icon name="search" size={16} />
          <input className="search" type="search" aria-label="搜索任务标题" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索任务标题…" />
        </label>
      </div>
      <Loading d={d} err={err} />
      {items.length > 0 && <div className="ticket-index__list">
        {items.map(t => <Row key={t.id} t={t} pick={picking ? { on: picked.has(t.id), toggle: () => toggle(t.id) } : undefined} />)}
      </div>}
      {d && !items.length && <Empty>
        <Icon name={qq ? 'search' : 'tickets'} size={26} />
        {qq || f !== 'all' ? <>没有符合条件的任务。<button className="ghost small" type="button" onClick={() => { setF('all'); setQ(''); setQq(''); setLimit(50) }}>清除筛选</button></> : <>还没有任务。<a href="#/new">创建第一项任务</a></>}
      </Empty>}
      {d && d.total > items.length && <button type="button" className="more" onClick={() => setLimit(limit + 50)}>加载更多（还有 {d.total - items.length} 张）</button>}
      {picking && (
        <>
          <div className="sticky-spacer" aria-hidden="true" />
          <div className="bulkbar">
            <span>已选 {picked.size} 项</span>
            <button type="button" className="small" onClick={() => setPicked(new Set(items.map(t => t.id)))}>全选本页</button>
            <button type="button" className="danger small" disabled={busy || !picked.size} onClick={remove}>删除所选</button>
          </div>
        </>
      )}
    </div>
  )
}

type TicketPrompt = { text: string; at: string }
type TicketInputItem = { id: string; kind: string; at: string; text?: string; note?: string; human?: boolean }
type UserEntry = { id: string; at: string; tag: string; text: string }
type TimelineItem = { kind: 'step'; at: number; step: Step } | { kind: 'user'; at: number; entry: UserEntry }

function parseUserInput(inp: TicketInputItem): UserEntry | null {
  const raw = (inp.text || '').trim()
  if (!raw) return null
  if (inp.kind === 'trigger') return { id: inp.id, at: inp.at, tag: inp.human ? '追加要求' : '来源消息', text: raw }
  if (inp.kind === 'note') return { id: inp.id, at: inp.at, tag: '补充说明', text: raw }
  if (inp.kind !== 'text') return null
  let m = /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '重新打开', text: m[1]!.trim() }
  m = /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '换模型', text: m[1]!.trim() }
  m = /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '继续指示', text: m[1]!.trim() }
  m = /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '追加要求', text: m[1]!.trim() }
  return null
}

function PromptBox({ prompt }: { prompt: TicketPrompt }) {
  const text = prompt.text.trim()
  if (!text) return null
  const long = text.length > 260 || text.split('\n').length > 5
  const preview = long ? `${text.slice(0, 240).trimEnd()}…` : text
  return (
    <div className="prompt-box">
      <div className="prompt-box__head">
        <span className="who" data-who="user">我</span>
        <b>任务要求</b>
        <time>{new Date(prompt.at).toLocaleString()}</time>
      </div>
      {long
        ? <><div className="prompt-box__text">{preview}</div><details><summary>展开全文</summary><pre>{text}</pre></details></>
        : <div className="prompt-box__text">{text}</div>}
    </div>
  )
}

function stripTicketWrapperForStep(raw: string): { tag?: string; text: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { text: '' }
  let m = /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '重新打开', text: m[1]!.trim() }
  m = /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '换模型', text: m[1]!.trim() }
  m = /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '继续指示', text: m[1]!.trim() }
  m = /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '追加要求', text: m[1]!.trim() }
  return { text: trimmed }
}

function StepList({ id, mainModel, active, goalChecking, prompt, inputs }: {
  id: string; mainModel?: string; active?: boolean; goalChecking?: boolean; prompt?: TicketPrompt; inputs?: TicketInputItem[]
}) {
  // 传原始 id，useSteps 内部统一 encodeURIComponent，避免双重编码缺陷
  const { steps, live } = useSteps(id)
  const modelName = useModelNames()
  const [all, setAll] = useState(false)
  const userEntries = (inputs || []).map(parseUserInput).filter((x): x is UserEntry => x !== null)
  const knownUserTexts = new Set(
    [prompt?.text || '', ...userEntries.map(u => u.text)]
      .map(s => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean),
  )
  const visibleSteps = steps.filter(step => {
    if (step.kind !== 'user') return true
    const clean = stripTicketWrapperForStep(step.detail || step.summary || '').text
    const norm = clean.replace(/\s+/g, ' ').trim()
    return Boolean(norm) && !knownUserTexts.has(norm)
  })
  const timeline: TimelineItem[] = [
    ...visibleSteps.map(step => {
      if (step.kind === 'user') {
        const unwrapped = stripTicketWrapperForStep(step.detail || step.summary || '')
        const tag = unwrapped.tag || (step.tool === 'steer' ? '实时改向' : step.tool === 'follow_up' ? '排队追问' : '指令')
        return {
          kind: 'user' as const,
          at: Date.parse(step.at) || 0,
          entry: { id: `step-${step.id}`, at: step.at, tag, text: unwrapped.text || step.detail || step.summary },
        }
      }
      return { kind: 'step' as const, at: Date.parse(step.at) || 0, step }
    }),
    ...userEntries.map(entry => ({ kind: 'user' as const, at: Date.parse(entry.at) || 0, entry })),
  ].sort((a, b) => a.at - b.at || (a.kind === b.kind ? 0 : a.kind === 'user' ? -1 : 1))
  const shown = all ? timeline.slice(-300) : timeline.slice(-SHOW_STEPS)
  const hidden = timeline.length - shown.length
  const mainName = modelName([...steps].reverse().find(s => s.model)?.model) || String(mainModel || '').split(' · ')[0]
  const delegating = [...steps].reverse().find(s => s.tool === 'subagent' && s.status === 'running')
  const busy = (delegating?.agents || []).filter(a => a.state === 'running')
  const last = steps[steps.length - 1]
  const working = !!active && (delegating !== undefined || (last !== undefined && last.kind !== 'turn'))
  let prev = ''
  return (
    <section className="card">
      <div className="headrow">
        <h2>执行过程 <small>{steps.length ? `共 ${steps.length} 步` : ''}</small></h2>
        <span className="meta"><span className={live ? 'dot on' : 'dot'} />{live ? '实时' : '轮询'}</span>
      </div>
      {prompt && <PromptBox prompt={prompt} />}
      {goalChecking && <p className="nowrun" data-who="goal"><i aria-hidden="true" /><span>宿主在检查目标：跑验收命令、让判定模型核对。主 AI 在等结果。</span></p>}
      {working && !goalChecking && (
        <p className="nowrun" data-who={delegating ? 'sub' : 'main'}>
          <i aria-hidden="true" />
          {delegating
            ? busy.length > 0
              ? <span>子代理在干活：<b>{busy.map(a => `${roleName(a)}（${modelName(a.model) || '模型未知'}）`).join('、')}</b>。主 AI{mainName ? `（${mainName}）` : ''}在等它们交回结果。</span>
              : <span>主 AI 派出了子代理，正在排队启动。</span>
            : <span>主 AI 在干活{mainName ? <>，用的是 <b>{mainName}</b></> : null}。</span>}
        </p>
      )}
      {!timeline.length && <Empty>还没有记录到步骤：可能在排队、准备文件，或者这是较早的旧任务。</Empty>}
      {hidden > 0 && <button type="button" className="ghost small" onClick={() => setAll(true)}>显示更早的 {hidden} 条</button>}
      {!!shown.length && (
        <ol className="steps">
          {shown.map(item => {
            if (item.kind === 'user') {
              const u = item.entry
              const long = u.text.length > 260 || u.text.split('\n').length > 5
              return (
                <li key={`u-${u.id}`} data-st="user">
                  <time>{new Date(u.at).toLocaleTimeString()}</time>
                  <span className="who" data-who="user">我</span>
                  <b>{u.tag}</b>
                  <div className="user-msg">{long ? `${u.text.slice(0, 240).trimEnd()}…` : u.text}</div>
                  {long && <details><summary>看全文</summary><pre>{u.text}</pre></details>}
                </li>
              )
            }
            const s = item.step
            const sub = s.tool === 'subagent'
            const who = s.kind === 'turn' || s.kind === 'goal' ? '' : sub ? 'sub' : 'main'
            const m = who === 'main' ? modelName(s.model) : ''
            const tag = who === 'sub' ? '子代理' : who === 'main' ? (m && m !== prev ? `主 AI · ${m}` : '主 AI') : ''
            if (m) prev = m
            return (
              <li key={s.id} data-st={s.status}>
                <time>{new Date(s.at).toLocaleTimeString()}</time>
                {tag && <span className="who" data-who={who} title={m ? `主 AI 用的模型：${m}` : undefined}>{tag}</span>}
                {!sub && <b>{(s.tool && (TOOL_WORD[s.tool] || TOOL_LABEL[s.tool])) || s.tool || KIND_WORD[s.kind] || s.kind}</b>} <span>{s.summary}</span>
                {s.status === 'running' ? <em> 进行中</em> : s.ms ? <em> {(s.ms / 1000).toFixed(1)}s</em> : null}
                {sub && !!s.agents?.length && (
                  <span className="agents">
                    {s.agents.map((a, i) => {
                      const st = agentState(a, s.status)
                      return <span key={i} className="agent" data-st={st}>{roleName(a)}{a.model && <small>{modelName(a.model)}</small>}<i>{AGENT_WORD[st] || st}</i></span>
                    })}
                  </span>
                )}
                {s.detail && s.detail !== s.summary && <details><summary>{s.kind === 'tool' ? '看输出' : '看全文'}</summary><pre>{s.detail}</pre></details>}
              </li>
            )
          })}
        </ol>
      )}
      {all && timeline.length > SHOW_STEPS && <button type="button" className="ghost small" onClick={() => setAll(false)}>只看最新 {SHOW_STEPS} 条</button>}
    </section>
  )
}

function Files({ id }: { id: string }) {
  const [path, setPath] = useState('')
  const { d, err } = usePoll<any>(`api/tickets/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`, 30000)
  const up = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const base = `api/tickets/${encodeURIComponent(id)}`
  return (
    <div>
      <p className="crumbs"><button type="button" className="ghost small" onClick={() => setPath('')}>工作区</button>{path && <> / <span className="mono">{path}</span></>}</p>
      <Loading d={d} err={err} />
      {d && !d.exists && <Empty>工作区还没有文件。</Empty>}
      {d?.type === 'dir' && (
        <ul className="files">
          {path && <li><button type="button" className="ghost" onClick={() => setPath(up)}>⬑ 上一级</button></li>}
          {(d.entries || []).map((e: any) => (
            <li key={e.name}>
              <button type="button" className="ghost" onClick={() => setPath(path ? `${path}/${e.name}` : e.name)}>
                {e.type === 'dir' ? '📁' : '📄'} {e.name}
              </button>
              <span className="meta mono">{bytes(e.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {d?.type === 'file' && (
        <div>
          <p className="actions">
            <button type="button" className="ghost small" onClick={() => setPath(up)}>← 返回</button>
            <a className="btn small" href={API(`${base}/files?path=${encodeURIComponent(path)}&download=1`)}>下载</a>
            <span className="meta">{bytes(d.size)} · {ago(d.modifiedAt)}</span>
          </p>
          {/\.(png|jpe?g|gif|webp|svg)$/i.test(path)
            ? <img className="preview" alt={path} src={API(`${base}/files?path=${encodeURIComponent(path)}&raw=1`)} />
            : d.binary ? <Empty>二进制文件，请下载查看。</Empty>
              : <pre className="file">{d.text}{d.truncated ? '\n…（文件太长，只显示开头）' : ''}</pre>}
        </div>
      )}
      <p className="actions" style={{ marginTop: 12 }}>
        <a className="btn small" href={API(`${base}/archive?path=output`)}>打包下载 output</a>
        <a className="btn small" href={API(`${base}/archive?path=project`)}>打包下载项目</a>
      </p>
    </div>
  )
}

function CouncilPanel({ ticketId, current }: { ticketId: string; current?: { id: string } }) {
  const list = usePoll<any>(`api/councils?ticketId=${encodeURIComponent(ticketId)}&limit=10`, 15000)
  const [open, setOpen] = useState<string | null>(current?.id || null)
  const { busy, run } = useAction()
  const [topic, setTopic] = useState('')
  const items: any[] = list.d?.items || []
  return (
    <div>
      <div className="quick">
        <input value={topic} onChange={e => setTopic(e.target.value)} placeholder="想让几个 AI 角色讨论什么？（留空=讨论当前问题）" />
        <button type="button" className="primary small" disabled={busy} onClick={() => run(async () => {
          const r = await post('api/councils', { mode: 'decision', text: topic.trim() || '请就这张任务的当前问题给出建议', ticketId })
          setOpen(r?.id || null)
          setTopic('')
        }, '会商已开始', list.reload)}>召集会商</button>
      </div>
      {items.map(c => (
        <button key={c.id} type="button" className="row" onClick={() => setOpen(open === c.id ? null : c.id)}>
          <b>{c.topic.slice(0, 60)}</b>
          <span className="meta">{c.status} · {money(c.costUsd)} · {ago(c.createdAt)}</span>
        </button>
      ))}
      {list.d && !items.length && <Empty>这张任务还没有会商。</Empty>}
      {open && <CouncilDetail id={open} />}
    </div>
  )
}

function ModelSheet({ id, runnerId = 'pi', onClose, current, currentPermission }: { id: string; runnerId?: string; onClose: () => void; current?: string; currentPermission?: string }) {
  const models = usePoll<any>('api/models', 60000)
  const runners = usePoll<any>('api/runners', 60000)
  const [model, setModel] = useState(current || '')
  const [permissionMode, setPermissionMode] = useState(currentPermission || '')
  const [text, setText] = useState('请按新配置继续执行。')
  const { busy, run } = useAction()
  const items: any[] = models.d?.items || []
  useEffect(() => {
    if (runnerId === 'pi' && !model && items.length > 0 && items[0]?.ref) {
      setModel(items[0].ref)
    }
  }, [runnerId, model, items])
  return (
    <Sheet title="切换模型与执行权限" onClose={onClose}>
      <div className="field">
        <span>模型</span>
        <RunnerModelSelect
          runnerId={runnerId}
          runners={runners.d?.items || []}
          gatewayModels={items}
          defaultGatewayModel={models.d?.default}
          value={model}
          onChange={setModel}
          ariaLabel="模型"
        />
      </div>
      <label className="field">
        <span>AI 执行权限（最高完全权限）</span>
        <select value={permissionMode} onChange={e => setPermissionMode(e.target.value)}>
          <option value="">保持当前权限</option>
          <option value="bypassPermissions">⚡ 完全权限（最高权限：跳过全部审批与沙箱）</option>
          <option value="auto">智能全自动</option>
          <option value="acceptEdits">自动编辑</option>
          <option value="dontAsk">非交互免确认</option>
          <option value="manual">谨慎受限</option>
          <option value="plan">仅规划只读</option>
        </select>
      </label>
      <label className="field"><span>附一句话</span><input value={text} onChange={e => setText(e.target.value)} /></label>
      <button
        type="button"
        className="primary wide"
        disabled={busy || (!model && !permissionMode) || !text.trim()}
        onClick={() => run(() => post(`api/tickets/${encodeURIComponent(id)}/reply`, {
          text,
          ...(model ? { model } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        }), '已更新配置并发送', onClose)}
      >
        确定
      </button>
    </Sheet>
  )
}

function SecretsSheet({ id, granted, onClose }: { id: string; granted: string[]; onClose: () => void }) {
  const all = usePoll<any>('api/secrets', 60000)
  const [sel, setSel] = useState<Set<string>>(new Set(granted))
  const { busy, run } = useAction()
  return (
    <Sheet title="这张任务能用的密钥" onClose={onClose}>
      {(all.d?.items || []).map((s: any) => (
        <label key={s.name} className="check">
          <input type="checkbox" checked={sel.has(s.name)} onChange={() => setSel(p => { const n = new Set(p); n.has(s.name) ? n.delete(s.name) : n.add(s.name); return n })} />
          <span className="mono">{s.name}</span>
          <span className="meta">{s.description}</span>
        </label>
      ))}
      {all.d && !(all.d.items || []).length && <Empty>还没有密钥，请先到「密钥库」页添加。</Empty>}
      <button type="button" className="primary wide" disabled={busy} onClick={() => run(() => put(`api/tickets/${encodeURIComponent(id)}/secrets`, { names: [...sel] }), '已保存', onClose)}>保存</button>
    </Sheet>
  )
}

export function TicketDetail({ id }: { id: string }) {
  const { d, err, reload } = usePoll<any>(`api/tickets/${encodeURIComponent(id)}`)
  const [text, setText] = useState('')
  const [tab, setTab] = useState('')
  const [sheet, setSheet] = useState<'' | 'model' | 'secrets' | 'more' | 'goal'>('')
  const { busy, run } = useAction()
  const base = `api/tickets/${encodeURIComponent(id)}`
  const ended = d?.status === 'ended'
  const cur = tab || (d && !ended && !d.attention ? 'steps' : 'result')
  const gap = !err ? receiptGap(id, d) : undefined
  const composer = useRef<HTMLTextAreaElement>(null)
  const [draftStamp, setDraftStamp] = useState('')
  const stale = !!draftStamp && draftStamp !== gap?.stamp
  const prepare = () => {
    if (!gap?.draft || busy || text) return
    setDraftStamp(gap.stamp)
    setText(gap.draft)
    composer.current?.focus()
  }
  useEffect(() => {
    const el = composer.current
    if (el && (!text || draftStamp)) {
      el.style.height = 'auto'
      if (text) el.style.height = Math.min(140, el.scrollHeight) + 'px'
    }
  }, [text, draftStamp])
  const send = () => {
    if (!text.trim() || stale || busy) return
    run(async () => {
      if (draftStamp) {
        const latest = await get(base)
        if (!composer.current || receiptGap(id, latest)?.stamp !== draftStamp) {
          setDraftStamp('expired')
          void reload()
          throw new Error('任务或验收记录有变化，补验请求未发送。')
        }
      }
      return post(`${base}/reply`, { text })
    }, ended ? '已重新打开' : '已发送', () => { setText(''); setDraftStamp(''); void reload() })
  }
  const acceptTicket = (mode: 'manual' | 'ai') => {
    if (busy) return
    run(async () => {
      const res = await post<{ ok: boolean; met?: boolean; message?: string }>(`${base}/accept`, { mode })
      const passed = res?.met ?? (mode === 'manual')
      toast(res?.message || (passed ? '验收成功' : 'AI 自动验收未通过'), !passed)
      void reload()
    })
  }
  const reports: any[] = d?.reports || []
  const last = reports[reports.length - 1]
  const [rawReport, setRawReport] = useState(false)
  const deleteTicket = async () => {
    if (!await confirmAction('删除这张任务？会删除任务记录和工作区文件，花费记录保留。', { title: '删除任务', danger: true, okLabel: '删除' })) return
    run(() => del(base, { deleteWorkspace: true, force: !ended }), '已删除', () => { location.hash = '#/tickets' })
  }
  const tone = !d ? 'run' : ended ? (d.outcome === 'failed' ? 'bad' : 'done') : d.attention ? 'human' : 'run'
  return (
    <div className="detail page">
      <div className="headrow">
        <a href="#/tickets" className="back only-desktop"><Icon name="back" size={16} />全部任务</a>
        <a href={`#/workbench/${encodeURIComponent(id)}`} className="btn small">
          <Icon name="workbench" size={14} />在工作台查看直播
        </a>
      </div>
      <h1>{d?.title || '…'}</h1>
      <Loading d={d} err={err} />
      {d && (
        <div className="dmeta">
          <span className="pill" data-tone={gap ? 'human' : tone}>{gap ? '执行结束 · ' + gap.label : d.stageLabel}</span>
          {d.runnerId && <span className="mono" title="绑定执行引擎"><Icon name="workbench" size={15} />{d.runnerId}</span>}
          {d.model?.label && <span><Icon name="model" size={15} />{d.model.label}</span>}
          {d.thinkingLevel && <span title="思考等级">思考：{THINKING_LABEL[d.thinkingLevel] || d.thinkingLevel}</span>}
          {d.permissionMode && (
            <span className={d.permissionMode === 'bypassPermissions' ? 'wb-chip is-bypass' : undefined} title="AI 执行权限">
              权限：{PERMISSION_LABEL[d.permissionMode] || d.permissionMode}
            </span>
          )}
          {d.project?.name && (
            <span title={d.project.mode === 'direct' ? '直接修改项目库原件' : '在项目副本上修改'}>
              📁 {d.project.name}{d.project.mode === 'direct' ? '（直接改原件）' : ''}{d.project.preparing ? ' · 正在准备文件' : ''}
            </span>
          )}
          {d.cwd && <span className="mono" title={d.cwd}>📂 {d.cwd}</span>}
          <span className="mono"><Icon name="coin" size={15} />{money(d.usage?.totalUsd)}</span>
          <span><Icon name="clock" size={15} />更新于 {ago(d.updatedAt)}</span>
        </div>
      )}
      {d?.attention?.question && <div className="ask"><b>等你回答</b><p>{d.attention.question}</p></div>}
      {d?.delivery && <p className="warn">结果没送达：{d.delivery.error}</p>}
      {d?.goal && <GoalCard id={id} goal={d.goal} ended={ended} onChange={reload} />}
      <Tabs value={cur} onChange={setTab} items={[['steps', '过程'], ['result', '结果与回执'], ['review', '代码审查'], ['files', '文件'], ['council', '会商'], ['info', '信息']]} />
      {cur === 'steps' && <StepList id={id} mainModel={d?.model?.label} active={!!d && d.status !== 'ended' && !d.attention} goalChecking={!!d?.goal?.checking} prompt={d?.prompt} inputs={d?.inputs} />}
      {cur === 'result' && (
        <>
          {d?.receipt?.ticketId === id && <DeliveryReceiptCard ticketId={id} receipt={d.receipt}
            canAccept={!err && ended && (d.outcome === 'completed' || d.outcome === 'merged') && !d.needsPerson && !d.attention}
            onAccepted={reload}
            nextStep={gap && <TicketReceiptNext gap={gap} onDraft={prepare} occupied={!!text} busy={busy}
              onAcceptAi={() => acceptTicket('ai')} onAcceptManual={() => acceptTicket('manual')} acceptBusy={busy} />}
            completed={!err && ended && (d.outcome === 'completed' || d.outcome === 'merged') && !d.needsPerson && !d.attention} />}
          {d?.contract && <ContractCard ticketId={id} contract={d.contract} onUpdated={reload} />}
          {last ? (
            <div className="card">
              <div className="headrow">
                <h2>最新报告 <small>{last.state} · {ago(last.at)}</small></h2>
                <button type="button" className="ghost small" onClick={() => setRawReport(v => !v)}>{rawReport ? '排版视图' : '原文'}</button>
              </div>
              {rawReport ? <pre className="report">{last.summary}</pre> : <Markdown text={last.summary} />}
            </div>
          ) : <Empty>还没有报告。</Empty>}
          {reports.length > 1 && (
            <details>
              <summary>更早的报告（{reports.length - 1} 份）</summary>
              {reports.slice(0, -1).reverse().map((r: any) => <pre key={r.id + r.at}>{r.state} · {r.at}{'\n'}{r.summary}</pre>)}
            </details>
          )}
          {!!d?.previews?.length && (
            <>
              <h2>预览</h2>
              {d.previews.map((p: any) => (
                <div className="row" key={p.port}>
                  <a href={p.url} target="_blank" rel="noopener">{p.title || `端口 ${p.port}`}</a>
                  <span className="meta">
                    {p.active ? '在线' : '已停止（显示留存文件）'} ·{' '}
                    <button type="button" className="ghost small" onClick={() => navigator.clipboard?.writeText(p.url).then(() => toast('已复制'), () => toast('复制失败', true))}>复制链接</button>
                  </span>
                </div>
              ))}
            </>
          )}
          {!!d?.links?.length && (
            <>
              <h2>链接</h2>
              {d.links.filter((l: any) => /^https?:\/\//.test(l.url)).map((l: any) => <a className="row" key={l.url} href={l.url} target="_blank" rel="noopener">{l.title || l.url}</a>)}
            </>
          )}
        </>
      )}
      {cur === 'review' && <TicketDiffReviewPanel ticketId={id} onChanged={reload} />}
      {cur === 'files' && <Files id={id} />}
      {cur === 'council' && <CouncilPanel ticketId={id} current={d?.council} />}
      {cur === 'info' && d && (
        <div className="card">
          <dl className="kvs">
            <dt>编号</dt><dd className="mono">{d.id}</dd>
            <dt>执行器</dt><dd className="mono">{d.runnerId || 'pi'}</dd>
            <dt>模型</dt><dd>{d.model?.label}（{d.model?.providerName}）</dd>
            {d.thinkingLevel && <><dt>思考等级</dt><dd>{THINKING_LABEL[d.thinkingLevel] || d.thinkingLevel}</dd></>}
            {d.permissionMode && <><dt>执行权限</dt><dd>{PERMISSION_LABEL[d.permissionMode] || d.permissionMode}</dd></>}
            {d.cwd && <><dt>自定义目录</dt><dd className="mono">{d.cwd}</dd></>}
            {d.externalSessionId && <><dt>外部会话</dt><dd className="mono">{d.externalSessionId}</dd></>}
            <dt>花费</dt><dd>{money(d.usage?.totalUsd)} · {d.usage?.calls ?? 0} 次调用 · 命中 {Math.round((d.usage?.hitRate || 0) * 100)}%</dd>
            {d.byAgent?.some((a: any) => a.agent) && (
              <><dt>按角色</dt><dd>{d.byAgent.map((a: any) => `${a.agent ? (ROLE_NAME[a.agent] || a.agent) : '主 AI'} ${money(a.usd)}（${a.calls} 次）`).join('，')}</dd></>
            )}
            <dt>密钥</dt><dd>{(d.secrets || []).join('、') || '无'}</dd>
            <dt>授权</dt><dd>{d.mandate?.strength}，来自 {d.mandate?.actor?.id}</dd>
            <dt>目录</dt><dd className="mono">{d.workspace?.path}</dd>
            <dt>创建</dt><dd>{new Date(d.createdAt).toLocaleString()}</dd>
          </dl>
          <h2>事件</h2>
          {(d.events || []).slice(0, 30).map((e: any, i: number) => <p key={e.id ?? i} className="meta" data-lv={e.level}>{ago(e.at)} · {e.text}</p>)}
        </div>
      )}
      {stale && <p role="alert" className="warn">无法确认最新回执，草稿已保留。请清空输入框后重新起草。</p>}
      <div className="sticky-spacer" aria-hidden="true" />
      <div className="compose">
        <button type="button" className="ghost" aria-label="更多操作" onClick={() => setSheet('more')}><Icon name="more" size={20} /></button>
        <textarea
          ref={composer}
          readOnly={!!draftStamp && busy}
          value={text}
          onChange={e => {
            if (!e.target.value) setDraftStamp('')
            setText(e.target.value)
            e.target.style.height = 'auto'
            e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`
          }}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && text.trim()) { e.preventDefault(); send() } }}
          placeholder={ended ? '写一句话重新打开…' : d?.attention ? '回答它的问题…' : '补充要求或追问…'}
          rows={1}
        />
        <button type="button" className="primary" onClick={send} disabled={busy || stale || !text.trim()}>
          {draftStamp ? '重新打开并发送' : '发送'}
        </button>
      </div>
      {sheet === 'more' && (
        <Sheet title="任务操作" onClose={() => setSheet('')}>
          {d?.canRetry && !ended && <button type="button" className="row" disabled={busy} onClick={() => run(() => post(`${base}/retry`, {}), '已重新排队', () => { setSheet(''); reload() })}>重试</button>}
          {!ended && <button type="button" className="row" disabled={busy} onClick={async () => { const n = await promptAction('给它留一条备注（不打断当前这一轮）', { title: '留备注', placeholder: '输入备注内容…' }); if (n?.trim()) run(() => post(`${base}/note`, { text: n }), '已送到', () => setSheet('')) }}>留备注（不打断）</button>}
          {!ended && !(d?.goal && (d.goal.status === 'active' || d.goal.status === 'paused')) && <button type="button" className="row" onClick={() => setSheet('goal')}>设定目标（没达成就不停）</button>}
          <button type="button" className="row" onClick={() => setSheet('model')}>切换模型 / 执行权限</button>
          <button type="button" className="row" onClick={() => setSheet('secrets')}>管理可用密钥</button>
          {!ended && <button type="button" className="row danger" disabled={busy} onClick={async () => { const r = await promptAction('停止这张任务？可以写一句原因（可留空）', { title: '停止任务', placeholder: '原因（可选）', okLabel: '停止' }); if (r !== null) run(() => post(`${base}/stop`, r ? { reason: r } : {}), '已停止', () => { setSheet(''); reload() }) }}>停止任务</button>}
          <button type="button" className="row danger" disabled={busy} onClick={deleteTicket}>删除任务</button>
        </Sheet>
      )}
      {sheet === 'goal' && <GoalSheet id={id} onClose={() => { setSheet(''); reload() }} />}
      {sheet === 'model' && <ModelSheet id={id} runnerId={d?.runnerId || 'pi'} current={d?.model?.ref} currentPermission={d?.permissionMode} onClose={() => { setSheet(''); reload() }} />}
      {sheet === 'secrets' && <SecretsSheet id={id} granted={d?.secrets || []} onClose={() => { setSheet(''); reload() }} />}
    </div>
  )
}
