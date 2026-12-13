import { useEffect, useRef, useState, type ReactNode } from 'react'
import { del, post, put } from './api'
import { ago, usePoll } from './hooks'
import { ToolProviderPolicyPanel } from './tools'
import { toast, useAction, Empty, QrSvg, confirmAction, safeDecode, useMediaQuery } from './ui'
import './styles/tools-sync.css'

/* ---------- 基础表单件 ---------- */
type Ref = { provider: string; model: string } | null
const refKey = (r?: Ref | { provider?: string; model?: string }) => (r && r.provider && r.model ? `${r.provider}/${r.model}` : '')
const parseRef = (s: string): Ref => { const i = s.indexOf('/'); return i > 0 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : null }
const segs = () => location.hash.replace(/^#\//, '').split('?')[0]!.split('/').slice(1).map(safeDecode)

const Hint = ({ children }: { children?: ReactNode }) => (children ? <small className="hint">{children}</small> : null)
function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <section className="group"><h3>{title}</h3><Hint>{hint}</Hint>{children}</section>
}
function Check({ label, hint, v, set }: { label: string; hint?: string; v: any; set: (v: boolean) => void }) {
  return <label className="check"><input type="checkbox" checked={!!v} onChange={e => set(e.target.checked)} /><span><b>{label}</b><Hint>{hint}</Hint></span></label>
}
function Num({ label, hint, v, set, min, max, step }: { label: string; hint?: string; v: any; set: (v: number) => void; min?: number; max?: number; step?: number }) {
  const [text, setText] = useState(String(v ?? ''))
  useEffect(() => { if (Number(text) !== v) setText(String(v ?? '')) }, [v]) // eslint-disable-line react-hooks/exhaustive-deps
  return <label className="field"><span>{label}</span><Hint>{hint}</Hint>
    <input type="number" inputMode="decimal" min={min} max={max} step={step ?? 'any'} value={text}
      onChange={e => { setText(e.target.value); const n = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(n)) set(n) }} /></label>
}
function Text({ label, hint, v, set, mono, placeholder }: { label: string; hint?: string; v: any; set: (v: string) => void; mono?: boolean; placeholder?: string }) {
  return <label className="field"><span>{label}</span><Hint>{hint}</Hint><input className={mono ? 'mono' : ''} value={v ?? ''} placeholder={placeholder} onChange={e => set(e.target.value)} /></label>
}
function Area({ label, hint, v, set, rows = 4 }: { label: string; hint?: string; v: any; set: (v: string) => void; rows?: number }) {
  return <label className="field"><span>{label}</span><Hint>{hint}</Hint><textarea className="big" rows={rows} value={v ?? ''} onChange={e => set(e.target.value)} /></label>
}
function Select({ label, hint, v, set, options }: { label: string; hint?: string; v: any; set: (v: string) => void; options: [string, string][] }) {
  const opts = options.some(([k]) => k === v) || v == null ? options : [...options, [String(v), String(v)] as [string, string]]
  return <label className="field"><span>{label}</span><Hint>{hint}</Hint><select value={v ?? ''} onChange={e => set(e.target.value)}>{opts.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>
}
function Lines({ label, hint, v, set, mono }: { label: string; hint?: string; v: string[]; set: (v: string[]) => void; mono?: boolean }) {
  const joined = (v || []).join('\n')
  const [text, setText] = useState(joined)
  useEffect(() => {
    const normalized = text.split('\n').map(s => s.trim()).filter(Boolean).join('\n')
    if (normalized !== joined) setText(joined)
  }, [joined]) // eslint-disable-line react-hooks/exhaustive-deps
  return <label className="field"><span>{label}</span><Hint>{hint || '一行一个'}</Hint>
    <textarea className={mono ? 'big mono' : 'big'} rows={Math.max(3, Math.min(10, (v || []).length + 1))} value={text}
      onChange={e => { setText(e.target.value); set(e.target.value.split('\n').map(s => s.trim()).filter(Boolean)) }} /></label>
}
function Secret({ label, isSet, tail, v, set }: { label: string; isSet?: boolean; tail?: string; v: any; set: (v: string) => void }) {
  return <label className="field"><span>{label}</span><Hint>{isSet ? `已设置${tail ? `（尾号 ${tail}）` : ''}，留空表示不改` : '未设置'}</Hint>
    <input type="password" autoComplete="new-password" value={v ?? ''} placeholder={isSet ? '••••••（不改就留空）' : ''} onChange={e => set(e.target.value)} /></label>
}
function RefSelect({ label, hint, v, set, options, nullLabel }: { label: string; hint?: string; v: Ref | undefined; set: (v: Ref) => void; options: [string, string][]; nullLabel?: string }) {
  const key = refKey(v ?? null)
  const opts: [string, string][] = [...(nullLabel !== undefined ? [['', nullLabel] as [string, string]] : []), ...options]
  if (key && !opts.some(([k]) => k === key)) opts.push([key, `${key}（未启用）`])
  return <label className="field"><span>{label}</span><Hint>{hint}</Hint>
    <select value={key} onChange={e => set(parseRef(e.target.value))}>{opts.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>
}
function useModelOptions(): [string, string][] {
  const { d } = usePoll<any>('api/models', 600000)
  return (d?.items || []).map((m: any) => [m.ref, `${m.label || m.model}（${m.providerName}）`])
}
/** A list of editable cards with add / remove / reorder. */
function ListEdit<T>({ items, onChange, make, render, addLabel, title, empty }: {
  items: T[]; onChange: (v: T[]) => void; make: () => T; render: (item: T, upd: (patch: Partial<T>) => void, i: number) => ReactNode
  addLabel: string; title: (item: T, i: number) => string; empty?: string
}) {
  const upd = (i: number) => (patch: Partial<T>) => onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const move = (i: number, d: number) => { const n = [...items]; const [x] = n.splice(i, 1); n.splice(i + d, 0, x!); onChange(n) }
  return <div className="list">
    {!items.length && empty && <Empty>{empty}</Empty>}
    {items.map((item, i) => <details className="item" key={i} open={!title(item, i) || Boolean((item as any)?._new)}>
      <summary className="item__head"><b>{title(item, i) || '（未命名）'}</b>
        <span className="item__tools" onClick={e => e.preventDefault()}>
          {i > 0 && <button type="button" className="ghost small" aria-label="上移" onClick={() => move(i, -1)}>↑</button>}
          {i < items.length - 1 && <button type="button" className="ghost small" aria-label="下移" onClick={() => move(i, 1)}>↓</button>}
          <button type="button" className="ghost small danger" onClick={async () => { if (await confirmAction(`删除「${title(item, i) || '这一项'}」？`, { title: '删除条目', danger: true })) onChange(items.filter((_, j) => j !== i)) }}>删除</button>
        </span></summary>
      <div className="item__body">{render(item, upd(i), i)}</div>
    </details>)}
    <button type="button" className="addbtn" onClick={() => onChange([...items, make()])}>＋ {addLabel}</button>
  </div>
}

type FormProps = { f: any; set: (patch: any) => void; reload?: () => void; dirty?: boolean }

/* ---------- 各分区表单 ---------- */
function BudgetForm({ f, set }: FormProps) {
  return <Group title="三级费用护栏与软预警" hint="覆盖第三方网关与官方直连 CLI（未上报费用自动按 Token 估算）；达到软预警比例提醒一次不中断，达到 100% 上限自动暂停并询问是否提额。0 表示不限。">
    <Check label="启用费用上限" hint="关闭时只记账，不拦截" v={f.enabled} set={v => set({ enabled: v })} />
    <div className="cols">
      <Num label="单张任务上限（美元）" v={f.perTicketUsd} min={0} max={1000} step={0.1} set={v => set({ perTicketUsd: v })} />
      <Num label="单个 DAG 计划上限（美元）" v={f.perMissionUsd ?? 20} min={0} max={100000} step={1} set={v => set({ perMissionUsd: v })} />
    </div>
    <div className="cols">
      <Num label="每天上限（美元）" v={f.dailyUsd} min={0} max={100000} step={0.5} set={v => set({ dailyUsd: v })} />
      <Num label="软预警阈值比例（0.5–0.99）" hint="例如 0.8 表示达 80% 时推送一次预警" v={f.softWarnRatio ?? 0.8} min={0.5} max={0.99} step={0.05} set={v => set({ softWarnRatio: v })} />
    </div>
  </Group>
}

function PolicyForm({ f, set }: FormProps) {
  const ops = (key: 'allowedOperators' | 'feishuOperators', title: string, hint: string) => <Group title={title} hint={hint}>
    <ListEdit items={f[key] || []} onChange={v => set({ [key]: v })} make={() => ({ id: '', name: '' })} addLabel="添加操作员"
      title={(o: any) => o.name ? `${o.name}（${o.id}）` : o.id} empty="还没有操作员。"
      render={(o: any, upd) => <div className="cols"><Text label="ID" mono v={o.id} set={v => upd({ id: v })} /><Text label="名字" v={o.name} set={v => upd({ name: v })} /></div>} />
  </Group>
  return <>
    <Group title="接单">
      <Check label="暂停接单" hint="暂停后新消息不会被接成任务，进行中的任务不受影响" v={f.paused} set={v => set({ paused: v })} />
      <Select label="受理方式" v={f.acceptMode} set={v => set({ acceptMode: v })}
        options={[['auto', '自动：判断后直接开工'], ['observe', '观察：只记录判断，不开工'], ['off', '关闭自动判断']]} />
      <Num label="判断超时（秒）" v={f.evalTimeoutSeconds} min={1} set={v => set({ evalTimeoutSeconds: v })} />
    </Group>
    <Group title="受理规则" hint="AI 按这些规则判断一条消息该不该接。">
      <ListEdit items={f.rules || []} onChange={v => set({ rules: v })} addLabel="添加规则"
        make={() => ({ id: `rule-${Date.now().toString(36)}`, name: '', enabled: true, instruction: '' })}
        title={(r: any) => `${r.enabled ? '' : '［停用］'}${r.name}`}
        render={(r: any, upd) => <>
          <div className="cols"><Text label="名称" v={r.name} set={v => upd({ name: v })} /><Text label="ID" hint="字母、数字、-、_" mono v={r.id} set={v => upd({ id: v })} /></div>
          <Check label="启用" v={r.enabled} set={v => upd({ enabled: v })} />
          <Area label="规则说明" rows={5} v={r.instruction} set={v => upd({ instruction: v })} />
        </>} />
    </Group>
    {ops('allowedOperators', '后台 / 命令行操作员', '这些人发的指令会被当作明确授权。')}
    {ops('feishuOperators', '飞书操作员', '填飞书用户的 open_id。')}
  </>
}

const EXECUTOR_PERMISSION_OPTS: [string, string][] = [
  ['bypassPermissions', '完全权限（最高权限：跳过全部审批与沙箱，允许完全执行所有操作）'],
  ['auto', '智能全自动（自动放行常规代码修改、命令与测试）'],
  ['acceptEdits', '自动编辑（推荐默认：自动读写文件，高风险动作受工具策略约束）'],
  ['dontAsk', '非交互免确认（不阻塞询问，仅执行已授权工具）'],
  ['manual', '谨慎受限（工作区受限沙箱模式）'],
  ['plan', '仅规划只读（只分析与出方案，禁止直接修改文件或执行写命令）'],
]

function ExecutorForm({ f, set }: FormProps) {
  return <>
    <Group title="执行环境" hint="管理并发容器与各宿主机 AI CLI 引擎的通用资源与执行策略；改并发、超时与默认权限立即生效，不打断正在跑的任务。">
      <div className="cols">
        <Num label="同时运行的任务数" hint="1–8；4 核主机建议不超过 3" min={1} max={8} step={1} v={f.maxWorkers} set={v => set({ maxWorkers: v })} />
        <Text label="每个任务的 CPU" hint="如 1、1.5" v={f.cpus} set={v => set({ cpus: v })} />
        <Text label="每个任务的内存" hint="如 4g、512m" v={f.memory} set={v => set({ memory: v })} />
      </div>
      <Text label="容器镜像" mono v={f.image} set={v => set({ image: v })} />
    </Group>
    <Group title="长耗时防强停与默认执行权限" hint="解决 300 秒默认墙钟超时误杀长任务问题：默认放开总时长上限，仅在真正无任何输出的静默期超限时触发看门狗。">
      <Select
        label="默认 AI 工具执行权限"
        hint="当工作台或新任务未单独指定执行权限时生效；不同引擎会自动映射为各自最高兼容参数（最高为完全权限）"
        v={f.defaultPermissionMode ?? 'acceptEdits'}
        options={EXECUTOR_PERMISSION_OPTS}
        set={v => set({ defaultPermissionMode: v })}
      />
      <div className="cols">
        <Num
          label="单回合墙钟总超时上限（秒，0=不限）"
          hint="0–86400 秒，默认 0（不设墙钟强停，支持几十上百分钟长任务）"
          min={0}
          max={86400}
          step={60}
          v={f.runnerTimeoutSec ?? 0}
          set={v => set({ runnerTimeoutSec: v })}
        />
        <Num
          label="执行器无输出静默看门狗（分钟，0=关闭）"
          hint="0–1440 分钟，默认 120 分钟（持续有日志/流式输出会自动续期，仅彻底僵死才中止）"
          min={0}
          max={1440}
          step={10}
          v={f.idleTimeoutMin ?? 120}
          set={v => set({ idleTimeoutMin: v })}
        />
      </div>
    </Group>
  </>
}

const DEFAULT_PRICE = { input: 0, cacheRead: 0, output: 0 }
function ModelEdit({ m, upd, providerId, isNew }: { m: any; upd: (p: any) => void; providerId: string; isNew: boolean }) {
  const { busy, run } = useAction()
  const price = m.price || DEFAULT_PRICE
  return <>
    <div className="cols">
      <Text label="模型 ID" mono v={m.id} set={v => upd({ id: v })} />
      <Text label="显示名" v={m.label} set={v => upd({ label: v })} />
    </div>
    <Text label="说明" hint="发任务时选模型会看到" v={m.description} set={v => upd({ description: v })} />
    <div className="cols">
      <Num label="输入价格" hint="美元 / 百万 token" min={0} v={price.input} set={v => upd({ price: { ...price, input: v } })} />
      <Num label="缓存命中价格" min={0} v={price.cacheRead} set={v => upd({ price: { ...price, cacheRead: v } })} />
      <Num label="输出价格" min={0} v={price.output} set={v => upd({ price: { ...price, output: v } })} />
    </div>
    <div className="cols">
      <Num label="上下文长度" step={1} v={m.contextWindow} set={v => upd({ contextWindow: v })} />
      <Num label="最大输出 token" step={1} v={m.maxTokens} set={v => upd({ maxTokens: v })} />
    </div>
    <div className="cols">
      <Check label="推理模型" v={m.reasoning} set={v => upd({ reasoning: v })} />
      <Check label="能看图" v={m.vision} set={v => upd({ vision: v })} />
      <Check label="允许自动挑选" v={m.autoPick} set={v => upd({ autoPick: v })} />
    </div>
    {!isNew && m.id && <button type="button" disabled={busy} onClick={() => run(async () => {
      const r = await post('api/settings/models/test', { provider: providerId, model: m.id }); toast(r?.message || (r?.ok ? '调用成功' : '调用失败'), !r?.ok)
    })}>{busy ? '测试中…' : '测试这个模型'}</button>}
  </>
}
function ProviderEdit({ p, upd }: { p: any; upd: (patch: any) => void }) {
  const { busy, run } = useAction()
  const discover = () => run(async () => {
    const r = await post('api/settings/models/discover', {
      ...(p._new ? {} : { provider: p.id }), api: p.api, baseUrl: p.baseUrl, ...(p.apiKey ? { apiKey: p.apiKey } : {}), ...(p.sessionHeader ? { sessionHeader: p.sessionHeader } : {}),
    })
    if (!r?.ok) { toast(r?.message || '获取失败', true); return }
    const have = new Set((p.models || []).map((m: any) => m.id))
    const add = (r.models || []).filter((m: any) => !have.has(m.id)).map((m: any) => ({
      id: m.id, label: m.label || '', description: '', reasoning: !!m.reasoning, vision: !!m.vision,
      contextWindow: m.contextWindow || 1_000_000, maxTokens: m.maxTokens || 131_072, autoPick: true, price: m.price || DEFAULT_PRICE,
    }))
    upd({ models: [...(p.models || []), ...add] })
    toast(add.length ? `新增 ${add.length} 个模型，记得保存` : '没有新模型')
  })
  return <>
    <div className="cols">
      <Text label="名称" v={p.name} set={v => upd({ name: v })} />
      <Text label="ID" hint={p._new ? '小写字母、数字、-；保存后不能改' : '保存后不能改'} mono v={p.id} set={v => { if (p._new) upd({ id: v }) }} />
    </div>
    <Check label="启用这个服务商" v={p.enabled} set={v => upd({ enabled: v })} />
    <Select label="接口类型" v={p.api} set={v => upd({ api: v })} options={[['openai-completions', 'OpenAI Completions 兼容'], ['openai-responses', 'OpenAI Responses API'], ['anthropic-messages', 'Anthropic Messages']]} />
    <Text label="接口地址" mono placeholder="https://api.example.com" v={p.baseUrl} set={v => upd({ baseUrl: v })} />
    <Secret label="API Key" isSet={p.apiKeySet} tail={p.apiKeyTail} v={p.apiKey} set={v => upd({ apiKey: v })} />
    <div className="cols">
      <Text label="会话头（可选）" hint="有的网关按这个请求头把同一任务路由到同一后端，保留缓存" mono v={p.sessionHeader} set={v => upd({ sessionHeader: v })} />
      <Num label="单次请求体上限（KB，0=不限）" hint="部分中转网关会在约 192KB 处静默截断末尾消息导致GY 智能体重复回答旧问题；填入网关安全上限（如 160）后自动从最旧历史裁剪并压缩，始终保住最新提问" min={0} max={102400} step={16} v={p.maxPromptKb ?? 0} set={v => upd({ maxPromptKb: Math.max(0, Math.round(v)) })} />
    </div>
    <div className="headrow"><h4>模型 <small>{(p.models || []).length}</small></h4>
      <button type="button" disabled={busy || !p.baseUrl} onClick={discover}>{busy ? '获取中…' : '从接口获取模型列表'}</button></div>
    <ListEdit items={p.models || []} onChange={v => upd({ models: v })} addLabel="手动添加模型"
      make={() => ({ id: '', label: '', description: '', reasoning: false, vision: false, contextWindow: 1_000_000, maxTokens: 131_072, autoPick: true, price: { ...DEFAULT_PRICE } })}
      title={(m: any) => m.label ? `${m.label}（${m.id}）` : m.id}
      render={(m: any, mu) => <ModelEdit m={m} upd={mu} providerId={p.id} isNew={!!p._new} />} />
  </>
}
function ModelsForm({ f, set }: FormProps) {
  const providers: any[] = f.providers || []
  const opts: [string, string][] = providers.filter(p => p.enabled).flatMap(p => (p.models || []).filter((m: any) => m.id).map((m: any) => [`${p.id}/${m.id}`, `${m.label || m.id}（${p.name}）`] as [string, string]))
  const r = f.routing || {}
  const a = r.assessor || {}
  const setR = (patch: any) => set({ routing: { ...r, ...patch } })
  const healthPoll = usePoll<{ items: any[] }>('api/models/health', 15000)
  const { busy, run } = useAction()
  const healthItems = healthPoll.d?.items ?? []
  const circuitLabel = (c: string) => c === 'open' ? '已熔断' : c === 'half_open' ? '探活中' : '正常'
  return <>
    <div style={{ marginBottom: 14 }}>
      <ToolProviderPolicyPanel providers={providers} />
    </div>
    <Group title="默认用哪个模型">
      <RefSelect label="默认执行模型" hint="任务没指定模型时用它" v={r.worker} options={opts} set={v => v && setR({ worker: v })} />
      <Check label="让它自己挑模型" hint="开启后会按任务难度在“允许自动挑选”的模型里选" v={r.autoSelect} set={v => setR({ autoSelect: v })} />
      <Check label="开工前先分析任务" hint="用一个模型先判断消息该不该接、怎么接" v={a.enabled} set={v => setR({ assessor: { ...a, enabled: v } })} />
      {a.enabled && <div className="cols">
        <RefSelect label="分析用的模型" v={{ provider: a.provider, model: a.model }} options={opts} set={v => v && setR({ assessor: { ...a, ...v } })} />
        <Num label="分析超时（秒）" min={5} max={120} step={1} v={a.timeoutSec} set={v => setR({ assessor: { ...a, timeoutSec: v } })} />
      </div>}
    </Group>
    <Group title="模型健康与自动熔断（近 24 小时）" hint="同一模型连续 3 次上游失败会自动熔断 3 分钟并优先路由到健康备选模型；手动重置可立即恢复。">
      <div className="actions" style={{ marginTop: 0, marginBottom: 8 }}>
        <button type="button" className="small" onClick={() => healthPoll.reload()}>刷新健康度</button>
        {healthItems.some(h => h.circuitState !== 'closed' || h.consecutiveFailures > 0) && (
          <button type="button" className="small" disabled={busy} onClick={() => run(() => post('api/models/health/reset', {}), '已重置全部模型熔断状态', healthPoll.reload)}>
            全部重置熔断
          </button>
        )}
      </div>
      {healthItems.length === 0 ? (
        <p className="meta">近 24 小时暂无调用采样记录，发起一次对话或测试模型后会自动生成健康指标。</p>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          {healthItems.map((h: any) => (
            <div key={h.ref} className="row row--split">
              <div>
                <b className="mono">{h.ref}</b>
                <span className={`pill ${h.circuitState === 'open' ? 'pill--bad' : h.circuitState === 'half_open' ? 'pill--warn' : 'pill--ok'}`} style={{ marginLeft: 8 }}>
                  {circuitLabel(h.circuitState)}
                </span>
                <div className="meta" style={{ marginTop: 2 }}>
                  可用率 {Math.round((h.successRate ?? 1) * 100)}%（{h.okCalls24h ?? 0}/{h.calls24h ?? 0}）· P50 {h.p50Ms}ms · P95 {h.p95Ms}ms
                  {h.consecutiveFailures > 0 ? ` · 连续失败 ${h.consecutiveFailures} 次` : ''}
                  {h.lastError ? ` · 最近报错：${String(h.lastError).slice(0, 60)}` : ''}
                </div>
              </div>
              {(h.circuitState !== 'closed' || h.consecutiveFailures > 0) && (
                <button type="button" className="small" disabled={busy} onClick={() => run(() => post('api/models/health/reset', { ref: h.ref }), `已重置 ${h.ref}`, healthPoll.reload)}>
                  重置熔断
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Group>
    <Group title="AI 服务商" hint="改了地址或密钥后先保存，再点“测试这个模型”。">
      <ListEdit items={providers} onChange={v => set({ providers: v })} addLabel="添加服务商"
        make={() => ({ _new: true, id: '', name: '', api: 'openai-completions', baseUrl: '', apiKey: '', sessionHeader: '', enabled: true, models: [] })}
        title={(p: any) => p.name ? `${p.enabled ? '' : '［停用］'}${p.name}（${(p.models || []).length} 个模型）` : ''}
        render={(p: any, upd) => <ProviderEdit p={p} upd={upd} />} />
    </Group>
  </>
}

function FeishuForm({ f, set }: FormProps) {
  return <>
    <Group title="飞书机器人" hint="在飞书开放平台创建应用后填写。">
      <Check label="启用飞书" v={f.enabled} set={v => set({ enabled: v })} />
      <Select label="接收方式" hint="使用长连接时，请在飞书开放平台「事件与回调 → 回调配置」中也选择「使用长连接接收回调」并勾选「卡片回传交互（card.action.trigger）」，即可在飞书里直接点击按钮一键确认高危操作、DAG 审批与密钥授权。" v={f.mode} set={v => set({ mode: v })} options={[['ws', '长连接（推荐，不需要公网回调地址）'], ['webhook', 'HTTP 回调']]} />
      <Select label="群聊里" v={f.groupMode} set={v => set({ groupMode: v })} options={[['mention', '@ 它才响应'], ['all', '所有消息都看']]} />
      <Select label="私聊消息处理方式" hint="选「GY 智能体」后，允许名单里的人私聊机器人即可自由对话、查进度/花费、智能派单并接收任务主动汇报；群聊仍按原方式直接建单。" v={f.routingMode || 'direct'} set={v => set({ routingMode: v })} options={[['director', 'GY 智能体（对话、查数据、派单、主动汇报）'], ['direct', '直接建工单（原方式）']]} />
      <Text label="App ID" mono v={f.appId} set={v => set({ appId: v })} />
      <Text label="接口地址" mono v={f.apiBase} set={v => set({ apiBase: v })} />
    </Group>
    <Group title="凭据">
      <Secret label="App Secret" isSet={f.appSecretSet} v={f.appSecret} set={v => set({ appSecret: v })} />
      <Secret label="Verification Token" isSet={f.verificationTokenSet} v={f.verificationToken} set={v => set({ verificationToken: v })} />
      <Secret label="Encryption Key" isSet={f.encryptKeySet} v={f.encryptKey} set={v => set({ encryptKey: v })} />
    </Group>
  </>
}
function QqForm({ f, set }: FormProps) {
  const { d: st, reload: reloadSt } = usePoll<any>('api/settings/qq/status', 5000)
  const { busy, run } = useAction()
  const stateLabel: Record<string, string> = { off: '未连接', connecting: '连接中…', connected: '已连接', error: '连接异常' }
  return <>
    <Group title="QQ 官方机器人（q.qq.com API v2）" hint="在 QQ 开放平台创建机器人并拿到 AppID / AppSecret 即可接入，原生支持按钮点击确认与选择、自动优化手机端阅读排版。">
      {st && (
        <div className="alert" data-lv={st.state === 'error' ? 'error' : st.state === 'connected' ? 'info' : 'warn'}>
          <b>实时状态：{stateLabel[st.state] || st.state}</b>（{st.mode === 'webhook' ? 'HTTP Webhook' : 'WebSocket 长连接'} · 收 {st.received ?? 0} / 发 {st.sent ?? 0} 条{st.richDisabled ? ' · 高阶按钮未授权，已自动切换纯文本优化排版' : ''}）
          {st.lastError && <div style={{ marginTop: 4 }}>{st.lastError}</div>}
          <div style={{ marginTop: 6 }}>
            <button type="button" className="ghost small" disabled={busy} onClick={() => run(async () => { await post('api/settings/qq/reconnect', {}); reloadSt() }, '已重建 QQ 连接')}>重建连接</button>
          </div>
        </div>
      )}
      <Check label="启用 QQ 机器人" v={f.enabled} set={v => set({ enabled: v })} />
      <Select
        label="接入方式"
        hint={f.mode === 'webhook'
          ? '请在 QQ 开放平台「开发设置 → 事件订阅」配置 Webhook 地址：https://你的公网域名/qq/events（已内置 Ed25519 op=13 验证与签名校验）。'
          : '长连接模式下程序主动连向 QQ 官方网关，无需公网域名与 HTTPS 证书，开箱即用。'}
        v={f.mode || 'ws'}
        set={v => set({ mode: v })}
        options={[['ws', 'WebSocket 长连接（推荐，免公网地址）'], ['webhook', 'HTTP Webhook 回调（/qq/events）']]}
      />
      <div className="cols">
        <Text label="App ID" mono placeholder="例如：102123456" v={f.appId} set={v => set({ appId: v })} />
        <Secret label="App Secret（clientSecret）" isSet={f.appSecretSet} v={f.appSecret} set={v => set({ appSecret: v })} />
      </div>
      <div className="cols">
        <Select label="消息处理方式" v={f.routingMode || 'director'} set={v => set({ routingMode: v })} options={[['director', 'GY 智能体（对话、按钮审批、主动汇报）'], ['direct', '直接建工单']]} />
        <Select label="QQ 群里触发方式" v={f.groupMode || 'mention'} set={v => set({ groupMode: v })} options={[['mention', '@机器人时触发（推荐）'], ['all', '读取群内全部消息']]} />
      </div>
      <Check label="启用原生可点击交互按钮与智能选项按钮" hint="发送高危确认、DAG 审批或识别到多选一提问时，自动附带可点击 QQ 按钮；若机器人尚未获官方按钮权限，网关拒绝后会自动降级为纯文本优化排版重发，绝不丢消息。" v={f.interactiveButtons !== false} set={v => set({ interactiveButtons: v })} />
      <Check label="沙箱环境" hint="仅用于 QQ 开放平台沙箱联调；正式上线请关闭" v={f.sandbox} set={v => set({ sandbox: v })} />
      <Lines label="允许访问的用户 openid 白名单（可选）" hint="一行一个 user_openid；留空表示允许所有收到消息的用户。私聊机器人发 /状态 后可在GY 智能体会话列表查看对应 openid。" mono v={f.allowedUsers || []} set={v => set({ allowedUsers: v })} />
    </Group>
    <Group title="高阶模板与网关参数（可选）" hint="仅当你在 QQ 开放平台申请并审核通过了自定义 Markdown/Keyboard 模板时填写；留空将使用内置动态按钮与无感纯文本降级。">
      <div className="cols">
        <Text label="Markdown 模板 ID（可选）" mono v={f.markdownTemplateId} set={v => set({ markdownTemplateId: v })} />
        <Text label="Keyboard 按钮模板 ID（可选）" mono v={f.keyboardTemplateId} set={v => set({ keyboardTemplateId: v })} />
      </div>
      <Text label="接口地址" mono v={f.apiBase} set={v => set({ apiBase: v })} />
    </Group>
  </>
}
function GithubForm({ f, set }: FormProps) {
  return <Group title="GitHub" hint="让 AI 拉代码、推分支、开 PR。令牌建议用 fine-grained PAT，只授权下面这些仓库。">
    <Check label="启用 GitHub" v={f.enabled} set={v => set({ enabled: v })} />
    <Lines label="允许的仓库" hint="一行一个，格式 owner/repo" mono v={f.repos || []} set={v => set({ repos: v })} />
    <div className="cols">
      <Text label="默认目标分支" v={f.defaultBase} set={v => set({ defaultBase: v })} />
      <Text label="API 地址" mono v={f.apiBase} set={v => set({ apiBase: v })} />
    </div>
    <Secret label="访问令牌" isSet={f.tokenSet} v={f.token} set={v => set({ token: v })} />
  </Group>
}
const EMAIL_PRESET_OPTS: [string, string][] = [
  ['gmail', 'Gmail（imap.gmail.com）'],
  ['qq', 'QQ 邮箱（imap.qq.com · 需开启 IMAP 并填授权码）'],
  ['163', '网易 163 邮箱（imap.163.com · 需填客户端授权码）'],
  ['outlook', 'Outlook / Office 365（STARTTLS 587）'],
  ['exmail', '腾讯企业邮（imap.exmail.qq.com）'],
  ['alimail', '阿里企业邮（imap.qiye.aliyun.com）'],
  ['custom', '自定义 IMAP / SMTP 服务器'],
]
function EmailForm({ f, set }: FormProps) {
  const custom = f.preset === 'custom'
  return <>
    <Group title="邮箱连接（通用 IMAP / SMTP）" hint="支持 Gmail、QQ、163、Outlook、企业邮与自建邮箱；可双向收指令回结果，也支持主动发邮件与安全报告推送。">
      <Check label="启用邮箱" v={f.enabled} set={v => set({ enabled: v })} />
      <Select label="邮箱服务商预设" v={f.preset || 'gmail'} set={v => set({ preset: v })} options={EMAIL_PRESET_OPTS} />
      <div className="cols">
        <Text label="邮箱地址" mono placeholder="you@example.com" v={f.address} set={v => set({ address: v })} />
        <Text label="发件显示名" placeholder="SuperAgent" v={f.displayName} set={v => set({ displayName: v })} />
      </div>
      <Secret label="应用专用密码 / 授权码" isSet={f.passwordSet} v={f.password} set={v => set({ password: v })} />
      {custom && <>
        <div className="cols">
          <Text label="IMAP 主机" mono placeholder="imap.example.com" v={f.imapHost} set={v => set({ imapHost: v })} />
          <Num label="IMAP 端口" min={1} max={65535} step={1} v={f.imapPort ?? 993} set={v => set({ imapPort: v })} />
        </div>
        <Check label="IMAP 启用 SSL/TLS" v={f.imapSecure ?? true} set={v => set({ imapSecure: v })} />
        <div className="cols">
          <Text label="SMTP 主机" mono placeholder="smtp.example.com" v={f.smtpHost} set={v => set({ smtpHost: v })} />
          <Num label="SMTP 端口" min={1} max={65535} step={1} v={f.smtpPort ?? 465} set={v => set({ smtpPort: v })} />
        </div>
        <Check label="SMTP 启用 SSL/TLS（587 STARTTLS 请取消勾选）" v={f.smtpSecure ?? true} set={v => set({ smtpSecure: v })} />
      </>}
    </Group>
    <Group title="个人收件箱保护与过滤" hint="连接个人常用邮箱时建议设置主题触发词，且不要将普通未读邮件标为已读。">
      <Lines label="允许的发件人" hint="一行一个邮箱地址；只有这些人发的邮件会被当作指令处理" mono v={f.allowedSenders || []} set={v => set({ allowedSenders: v })} />
      <div className="cols">
        <Text label="监控文件夹" hint="默认 INBOX，也可填专设文件夹名" mono v={f.folder || 'INBOX'} set={v => set({ folder: v })} />
        <Text label="主题触发关键词（可选）" hint="如 [SA] 或 superagent；留空则处理白名单发件人的全部未读" v={f.subjectPrefix || ''} set={v => set({ subjectPrefix: v })} />
      </div>
      <Check label="保护个人收件箱：忽略的普通邮件保持未读" hint="推荐开启，避免把非指令未读邮件标为已读" v={f.markIgnoredSeen === false} set={v => set({ markIgnoredSeen: !v })} />
      <div className="cols">
        <Num label="检查间隔（秒）" min={15} max={3600} step={1} v={f.pollSeconds} set={v => set({ pollSeconds: v })} />
        <Num label="附件上限（MB）" min={1} max={25} step={1} v={f.maxAttachmentMb} set={v => set({ maxAttachmentMb: v })} />
      </div>
    </Group>
  </>
}

const WECHAT_MODE_OPTS: [string, string][] = [
  ['ilink', '个人微信插件扫码直连（推荐 · 手机微信扫二维码即连，官方 iLink 长轮询免公网）'],
  ['wecom', '企业微信自建应用（企业微信后台开启微信插件）'],
  ['mp', '微信公众号 / 服务号（回调收指令 + 客服消息回复）'],
  ['webhook', '微信群机器人 / 个人微信桥接网关（企微机器人、Server酱、PushPlus 或 Wechaty/GeWeChat）'],
]
const WECHAT_ROUTE_OPTS: [string, string][] = [
  ['director', 'GY 智能体（推荐 · 多轮对话理解需求、查全平台数据、自动派单与汇报）'],
  ['direct', '直通工单模式（旧版行为 · 每条微信消息直接进入工单队列）'],
]
const DIRECTOR_NOTIFY_OPTS: [string, string][] = [
  ['all', '全平台所有任务的重要动态（完成、失败、阻塞提问、预算熔断、密钥审批、会商结论）'],
  ['wechat_only', '仅汇报通过微信GY 智能体派发或跟进过的任务'],
  ['off', '关闭主动推送（仅写入GY 智能体记忆，等你主动问时再回答）'],
]

function WechatIlinkCard({ onBound }: { onBound?: (userId?: string) => void }) {
  const [fastPoll, setFastPoll] = useState(false)
  const [localQr, setLocalQr] = useState<any>(null)
  const [verifyCode, setVerifyCode] = useState('')
  const autoStarted = useRef(false)
  const prevStatus = useRef('')
  const qrPoll = usePoll<any>('api/settings/wechat/qr/status', fastPoll ? 1500 : 8000)
  const { busy, run } = useAction()
  const qr = qrPoll.d?.qr || localQr
  const st = qrPoll.d?.status
  const bound = Boolean(st?.ilink?.bound)
  const waitingScan = qr && (qr.status === 'waiting' || qr.status === 'scanned' || qr.status === 'need_verifycode')

  useEffect(() => {
    setFastPoll(Boolean(waitingScan))
    if (qr?.status === 'confirmed' && prevStatus.current !== 'confirmed') {
      prevStatus.current = 'confirmed'
      onBound?.(qr.userId || st?.ilink?.userId)
    } else if (qr?.status && qr.status !== 'confirmed') {
      prevStatus.current = qr.status
    }
  }, [waitingScan, qr?.status, qr?.userId, st?.ilink?.userId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!qrPoll.d || autoStarted.current) return
    autoStarted.current = true
    if (!qrPoll.d.status?.ilink?.bound && !qrPoll.d.qr?.qrSvgDataUrl) {
      post('api/settings/wechat/qr/start', { force: false })
        .then((r: any) => { if (r?.qr) { setLocalQr(r.qr); setFastPoll(true); qrPoll.reload() } })
        .catch(() => undefined)
    }
  }, [qrPoll.d]) // eslint-disable-line react-hooks/exhaustive-deps

  const startQr = (force: boolean) => run(async () => {
    prevStatus.current = ''
    const r = await post('api/settings/wechat/qr/start', { force })
    if (r?.qr) setLocalQr(r.qr)
    setFastPoll(true)
    qrPoll.reload()
  }, force ? '二维码已刷新，请用手机微信扫描' : '请用手机微信扫描下方二维码')

  const submitCode = () => run(async () => {
    const r = await post('api/settings/wechat/qr/verify', { code: verifyCode.trim() })
    if (r?.qr) setLocalQr(r.qr)
    setVerifyCode('')
    qrPoll.reload()
  }, '已提交配对码')

  const unbind = async () => {
    if (!await confirmAction('确定断开当前绑定的个人微信并清除登录凭据？', { title: '断开个人微信', danger: true, okLabel: '确认断开' })) return
    await run(async () => {
      await post('api/settings/wechat/qr/logout', {})
      prevStatus.current = ''
      setLocalQr(null)
      qrPoll.reload()
    }, '已断开个人微信连接')
  }

  return <Group title="个人微信扫码直连（微信插件 / iLink）" hint="无需注册企业微信或公众号，无需公网 IP 与回调地址。用手机个人微信扫一扫下方二维码即可直接在微信里收发消息。">
    {bound && <div className="card" style={{ marginBottom: 12 }}>
      <p><b>✅ 已连接个人微信</b></p>
      <p className="meta mono">Bot ID：{st?.ilink?.accountId || '—'}{st?.ilink?.userId ? ` · 微信用户：${st.ilink.userId}` : ''}</p>
      {st?.ilink?.pausedMinutes && <p className="warn">登录凭据已失效（冷却剩余 {st.ilink.pausedMinutes} 分钟），请点击下方「重新扫码连接」。</p>}
      <div className="actions" style={{ marginTop: 10 }}>
        <button type="button" disabled={busy} onClick={() => startQr(true)}>重新扫码换绑</button>
        <button type="button" className="danger" disabled={busy} onClick={unbind}>断开连接</button>
      </div>
    </div>}

    {!bound && <div className="actions" style={{ marginBottom: 12 }}>
      <button type="button" className="primary" disabled={busy} onClick={() => startQr(Boolean(qr?.qrSvgDataUrl))}>
        {busy ? '正在获取二维码…' : qr?.qrSvgDataUrl ? '刷新二维码' : '生成扫码二维码'}
      </button>
    </div>}

    {qr?.qrSvgDataUrl && qr.status !== 'confirmed' && <div className="card" style={{ textAlign: 'center', padding: '18px 16px', marginBottom: 12 }}>
      <QrSvg dataUrl={qr.qrSvgDataUrl} size={220} alt="个人微信扫码连接二维码" />
      <p style={{ marginTop: 10, fontWeight: 600 }}>{qr.message || '请打开手机微信「扫一扫」扫描上方二维码'}</p>
      {qr.qrcodeUrl && <p className="meta" style={{ wordBreak: 'break-all' }}>备用扫码链接：<a href={qr.qrcodeUrl} target="_blank" rel="noopener">{qr.qrcodeUrl}</a></p>}
      {qr.status === 'need_verifycode' && <div className="quick" style={{ maxWidth: 320, margin: '10px auto 0' }}>
        <input className="mono" value={verifyCode} onChange={e => setVerifyCode(e.target.value)} placeholder="输入手机微信显示的数字" onKeyDown={e => { if (e.key === 'Enter' && verifyCode.trim()) submitCode() }} />
        <button type="button" className="primary" disabled={busy || !verifyCode.trim()} onClick={submitCode}>确认配对码</button>
      </div>}
      {(qr.status === 'expired' || qr.status === 'error') && <div style={{ marginTop: 10 }}>
        <button type="button" className="primary" disabled={busy} onClick={() => startQr(true)}>重新获取二维码</button>
      </div>}
    </div>}

    {!qr?.qrSvgDataUrl && !bound && qr?.message && <p className="meta">{qr.message}</p>}
  </Group>
}

function WechatForm({ f, set, reload, dirty }: FormProps) {
  const mode = f.mode || 'ilink'
  const callbackUrl = `${location.origin}/wechat/events`
  return <>
    <Group title="微信连接" hint="连接你的微信：随时在手机微信下指令、查结果、接收任务完成与红队高危漏洞告警。">
      <Check label="启用微信" v={f.enabled} set={v => set({ enabled: v })} />
      <Select label="接入方式" v={mode} set={v => {
        const patch: Record<string, unknown> = { mode: v }
        if (v === 'mp' && (!f.apiBase || f.apiBase === 'https://qyapi.weixin.qq.com')) patch.apiBase = 'https://api.weixin.qq.com'
        if (v === 'wecom' && (!f.apiBase || f.apiBase === 'https://api.weixin.qq.com')) patch.apiBase = 'https://qyapi.weixin.qq.com'
        set(patch)
      }} options={WECHAT_MODE_OPTS} />
      <Select label="消息处理方式" hint="开启「GY 智能体」后可在微信里自由聊天、查进度/花费/项目/工单并智能派单；发 /直通 可临时直建工单。" v={f.routingMode || 'director'} set={v => set({ routingMode: v })} options={WECHAT_ROUTE_OPTS} />
      <Check label="任务完成/结束时自动推送结果到微信" hint="直通模式下启用；GY 智能体模式下由「设置 → GY 智能体」的主动汇报策略接管" v={f.notifyOnComplete ?? true} set={v => set({ notifyOnComplete: v })} />
      {mode !== 'ilink' && <div className="field">
        <span>消息回调地址（配置到企业微信/公众号或桥接网关）</span>
        <div className="quick" style={{ marginTop: 6 }}>
          <input className="mono" readOnly value={callbackUrl} />
          <button type="button" onClick={() => navigator.clipboard?.writeText(callbackUrl).then(() => toast('已复制回调地址'), () => toast('复制失败', true))}>复制</button>
        </div>
      </div>}
    </Group>

    {mode === 'ilink' && <>
      <WechatIlinkCard onBound={uid => {
        if (!dirty && reload) { reload(); return }
        const list: string[] = Array.isArray(f.allowedUsers) ? f.allowedUsers : []
        set({ enabled: true, mode: 'ilink', ...(uid && !list.includes(uid) ? { allowedUsers: [...list, uid] } : {}) })
      }} />
      <Group title="服务器中继出口（可选）" hint="内网主机可通过固定公网服务器 HTTPS 反代转发 iLink 扫码、轮询与发信请求；留空则直连 ilinkai.weixin.qq.com。">
        <Text label="iLink 中继地址（可选）" mono placeholder="https://175.178.18.140/sa-ilink-relay" v={f.ilinkRelayUrl} set={v => set({ ilinkRelayUrl: v })} />
        <Secret label="iLink 中继密钥（可选，X-Ilink-Relay-Token）" isSet={f.ilinkRelayTokenSet} v={f.ilinkRelayToken} set={v => set({ ilinkRelayToken: v })} />
      </Group>
    </>}

    {mode === 'wecom' && <Group title="企业微信自建应用凭据" hint="在企业微信管理后台创建自建应用后，开启「微信插件」扫码关注，即可在个人微信里直接收发消息。">
      <div className="cols">
        <Text label="企业 ID（Corp ID）" mono v={f.corpId} set={v => set({ corpId: v })} />
        <Text label="应用 AgentId" mono v={f.agentId} set={v => set({ agentId: v })} />
      </div>
      <Secret label="应用 Secret（CorpSecret）" isSet={f.corpSecretSet} v={f.corpSecret} set={v => set({ corpSecret: v })} />
      <Secret label="回调 Token（可选，用于接收消息）" isSet={f.callbackTokenSet} v={f.callbackToken} set={v => set({ callbackToken: v })} />
      <Secret label="回调 EncodingAESKey（43 位，用于加密回调）" isSet={f.encodingAesKeySet} v={f.encodingAesKey} set={v => set({ encodingAesKey: v })} />
      <Text label="API 地址" mono v={f.apiBase || 'https://qyapi.weixin.qq.com'} set={v => set({ apiBase: v })} />
    </Group>}

    {mode === 'mp' && <Group title="微信公众号 / 服务号凭据">
      <Text label="AppID" mono v={f.appId} set={v => set({ appId: v })} />
      <Secret label="AppSecret" isSet={f.appSecretSet} v={f.appSecret} set={v => set({ appSecret: v })} />
      <Secret label="回调 Token" isSet={f.callbackTokenSet} v={f.callbackToken} set={v => set({ callbackToken: v })} />
      <Secret label="EncodingAESKey（安全模式必填）" isSet={f.encodingAesKeySet} v={f.encodingAesKey} set={v => set({ encodingAesKey: v })} />
      <Text label="API 地址" mono v={f.apiBase || 'https://api.weixin.qq.com'} set={v => set({ apiBase: v })} />
    </Group>}

    {mode === 'webhook' && <Group title="Webhook 推送 / 个人微信桥接" hint="支持企微群机器人、Server酱、PushPlus 一键推送；或填本地 Wechaty/GeWeChat 桥接地址实现个人微信双向收发。">
      <Secret label="推送 Webhook URL（企微群机器人 / Server酱 / PushPlus）" isSet={f.webhookUrlSet} v={f.webhookUrl} set={v => set({ webhookUrl: v })} />
      <Text label="双向桥接发送地址（可选，POST JSON {to, title, text}）" mono placeholder="http://127.0.0.1:3100/send" v={f.bridgeUrl} set={v => set({ bridgeUrl: v })} />
      <Secret label="桥接鉴权 Token（用于双向 Bearer 校验）" isSet={f.bridgeTokenSet} v={f.bridgeToken} set={v => set({ bridgeToken: v })} />
    </Group>}

    <Group title="权限控制">
      <Lines label="允许的用户 ID / OpenID（扫码直连后会自动填入你的微信用户 ID）" hint="一行一个：个人微信填扫码自动绑定的 ilink_user_id，企业微信填 UserID，公众号填 OpenID" mono v={f.allowedUsers || []} set={v => set({ allowedUsers: v })} />
    </Group>
  </>
}
function PreviewForm({ f, set }: FormProps) {
  return <Group title="网页预览" hint="AI 在容器里起的网页可以发布成临时链接。">
    <Check label="启用预览" v={f.enabled} set={v => set({ enabled: v })} />
    <div className="cols">
      <Num label="起始端口" step={1} min={1024} max={65535} v={f.portStart} set={v => set({ portStart: v })} />
      <Num label="结束端口" step={1} min={1024} max={65535} v={f.portEnd} set={v => set({ portEnd: v })} />
      <Num label="每张任务最多" step={1} min={1} max={10} v={f.perTicket} set={v => set({ perTicket: v })} />
    </div>
    <Text label="公网地址" hint="外部访问后台的地址，如 https://example.com/sa，末尾不要 /；留空则只给相对链接" mono v={f.publicBase} set={v => set({ publicBase: v })} />
  </Group>
}
function ProjectsForm({ f, set }: FormProps) {
  return <Group title="项目上传限制" hint="防止一个压缩包把磁盘撑满。">
    <div className="cols">
      <Num label="单个压缩包上限（MB）" step={1} min={1} v={f.maxUploadMb} set={v => set({ maxUploadMb: v })} />
      <Num label="解压后总大小上限（MB）" step={1} min={1} v={f.maxExtractMb} set={v => set({ maxExtractMb: v })} />
      <Num label="解压后文件数上限" step={1} min={1} v={f.maxFiles} set={v => set({ maxFiles: v })} />
    </div>
  </Group>
}
function CouncilForm({ f, set }: FormProps) {
  const opts = useModelOptions()
  return <>
    <Group title="会商" hint="让几个 AI 角色先讨论，再出任务书或建议。">
      <Check label="启用会商" v={f.enabled} set={v => set({ enabled: v })} />
      <Check label="发任务时默认勾选会商" v={f.defaultOn} set={v => set({ defaultOn: v })} />
      <div className="cols">
        <Num label="讨论轮数" hint="1–3" step={1} min={1} max={3} v={f.rounds} set={v => set({ rounds: v })} />
        <Num label="每条发言字数上限" hint="100–2000" step={1} min={100} max={2000} v={f.maxCharsPerTurn} set={v => set({ maxCharsPerTurn: v })} />
      </div>
      <RefSelect label="主持人模型" hint="主持人汇总发言、写任务书" nullLabel="跟随默认执行模型" v={f.moderator} options={opts} set={v => set({ moderator: v })} />
    </Group>
    <Group title="角色" hint="至少启用一个。">
      <ListEdit items={f.roles || []} onChange={v => set({ roles: v })} addLabel="添加角色"
        make={() => ({ id: `role-${Date.now().toString(36)}`, name: '', persona: '', enabled: true })}
        title={(r: any) => r.name ? `${r.enabled ? '' : '［停用］'}${r.name}` : ''}
        render={(r: any, upd) => <>
          <div className="cols"><Text label="名称" v={r.name} set={v => upd({ name: v })} /><Text label="ID" hint="小写字母、数字、-" mono v={r.id} set={v => upd({ id: v })} /></div>
          <Check label="启用" v={r.enabled} set={v => upd({ enabled: v })} />
          <Area label="人设" rows={5} v={r.persona} set={v => upd({ persona: v })} />
          <RefSelect label="这个角色用的模型" nullLabel="跟随主持人" v={r.model} options={opts}
            set={v => { if (v) upd({ model: v }); else { const { model: _m, ...rest } = r; upd({ ...rest, model: undefined }) } }} />
        </>} />
    </Group>
  </>
}
const ACCESS_OPTIONS: [string, string][] = [['ask', '只回答，不看文件'], ['read', '只读文件和搜索'], ['shell', '只读，可以运行命令'], ['write', '可以改文件（一次只跑一个）']]
function CollabForm({ f, set }: FormProps) {
  const opts = useModelOptions()
  return <>
    <Group title="多模型协作" hint="任务执行时，主 AI 可以把一部分工作交给下面的角色，每个角色可以用不同的模型。花费记在这张任务上，受费用上限约束。">
      <Check label="启用协作" hint="关掉后，之后启动的任务不再能叫子代理" v={f.enabled} set={v => set({ enabled: v })} />
      <div className="cols">
        <Num label="同时最多跑几个子代理" hint="1–4，容器只有 1 核时建议 2" step={1} min={1} max={4} v={f.maxConcurrent} set={v => set({ maxConcurrent: v })} />
        <Num label="每张任务最多调用几次" hint="0 表示不限（推荐）；填 1–200 则按子代理次数设上限" step={1} min={0} max={200} v={f.maxCalls} set={v => set({ maxCalls: v })} />
      </div>
    </Group>
    <Group title="角色" hint="主 AI 按说明决定叫谁。模型选“跟随任务自己的模型”时，用这张任务正在用的模型。">
      <ListEdit items={f.roles || []} onChange={v => set({ roles: v })} addLabel="添加角色" empty="还没有角色，主 AI 不会派子代理。"
        make={() => ({ id: `role-${Date.now().toString(36)}`, name: '', description: '', access: 'read', enabled: true, model: null, prompt: '' })}
        title={(r: any) => r.name ? `${r.enabled ? '' : '［停用］'}${r.name}` : ''}
        render={(r: any, upd) => <>
          <div className="cols"><Text label="名称" v={r.name} set={v => upd({ name: v })} /><Text label="ID" hint="主 AI 用它点名：小写字母、数字、-" mono v={r.id} set={v => upd({ id: v })} /></div>
          <Check label="启用" v={r.enabled} set={v => upd({ enabled: v })} />
          <div className="cols">
            <Select label="能做什么" v={r.access} options={ACCESS_OPTIONS} set={v => upd({ access: v })} />
            <RefSelect label="用的模型" nullLabel="跟随任务自己的模型" v={r.model ?? undefined} options={opts} set={v => upd({ model: v })} />
          </div>
          <Area label="给主 AI 看的说明" hint="写清它擅长什么、什么时候该叫它" rows={3} v={r.description} set={v => upd({ description: v })} />
          <Area label="给这个角色的提示词" rows={4} v={r.prompt} set={v => upd({ prompt: v })} />
        </>} />
    </Group>
    <p className="hint">“只读”“只回答”靠工具限制和提示词约束，不是安全边界：子代理和主 AI 在同一个容器里，权限不会比主 AI 更大。子代理拿不到汇报、发 PR、发邮件这些工具，也不能再往下派。</p>
  </>
}
function GoalForm({ f, set }: FormProps) {
  const opts = useModelOptions()
  return <>
    <Group title="目标" hint="发任务时可以设一个目标：执行者说做完了，宿主先跑验收命令、再让判定模型核对，没达成就让它接着干。下面是目标没写上限时用的默认值。">
      <div className="cols">
        <Num label="最多几轮检查" hint="1–200" step={1} min={1} max={200} v={f.maxRounds} set={v => set({ maxRounds: v })} />
        <Num label="一个目标最多花多少（美元）" hint="0.01–100" step={0.5} min={0.01} max={100} v={f.maxUsd} set={v => set({ maxUsd: v })} />
        <Num label="最长多少小时" hint="0.1–72" step={0.5} min={0.1} max={72} v={f.maxHours} set={v => set({ maxHours: v })} />
        <Num label="每条验收命令最多跑几秒" hint="10–14400（最高 4 小时，适配长时间构建/训练/全量测试）" step={30} min={10} max={14400} v={f.commandTimeoutSec} set={v => set({ commandTimeoutSec: v })} />
      </div>
      <RefSelect label="判定模型" hint="核对目标是否达成；想更严可以换成更强的模型" nullLabel="跟随任务自己的模型" v={f.judge ?? undefined} options={opts} set={v => set({ judge: v })} />
    </Group>
    <p className="hint">到了任何一个上限，任务会停下问你；回复“继续”就再给同样一批。验收命令在执行者自己的容器里跑，权限和执行者一样。</p>
  </>
}
const WEB_ORDERS: [string, string][] = [
  ['exa,gemini,claude', '先 Exa 免费搜索，失败再用 Gemini / Claude 自带搜索（推荐）'],
  ['gemini,exa,claude', '先 Gemini 自带搜索，失败再用 Exa / Claude'],
  ['exa,gemini', '先 Exa 免费搜索，失败再用 Gemini 自带搜索'],
  ['exa,claude', '先 Exa 免费搜索，失败再让 Claude 代搜'],
  ['claude,exa', '先 Claude 代搜，失败再用 Exa'],
  ['gemini', '只用 Gemini 自带搜索'],
  ['exa', '只用 Exa'],
  ['claude', '只用 Claude 代搜'],
]
function WebForm({ f, set }: FormProps) {
  const opts = useModelOptions()
  const order = (f.backends || []).join(',')
  return <>
    <Group title="联网搜索" hint="任务里的 AI（主 AI 和子代理）可以用“搜索”和“读网页”两个工具查资料。搜索由宿主代办，读网页在执行者自己的容器里进行。">
      <Check label="允许联网搜索" hint="关掉后，新启动的执行者拿不到这两个工具" v={f.enabled} set={v => set({ enabled: v })} />
      <Select label="搜索后端顺序" hint="前一个出错或被限流，就自动换下一个" v={order} options={WEB_ORDERS} set={v => set({ backends: v.split(',').filter(Boolean) })} />
      <RefSelect label="Gemini 自带搜索用的模型" hint="支持已启用服务商上的 Gemini 模型（内置 Google 搜索）；每次约 $0.01 搜索费加少量 token" nullLabel="自动：第一个可用的 Gemini（优先 flash / neon）" v={f.geminiModel ?? undefined} options={opts} set={v => set({ geminiModel: v })} />
      <RefSelect label="Claude 代搜用的模型" hint="要选 Anthropic 协议服务商上的 Claude；每次约 $0.01 搜索费加少量 token" nullLabel="自动：第一个可用的 Haiku / Claude" v={f.claudeModel ?? undefined} options={opts} set={v => set({ claudeModel: v })} />
      <Secret label="Exa API key（可选）" isSet={f.exaKeySet} v={f.exaKey} set={v => set({ exaKey: v })} />
    </Group>
    <Group title="每张任务的额度" hint="主 AI 和子代理合计；用完后工具会提示，任务不会中断。">
      <div className="cols">
        <Num label="最多搜索几次" hint="1–500" step={1} min={1} max={500} v={f.maxSearches} set={v => set({ maxSearches: v })} />
        <Num label="最多读几次网页" hint="1–1000" step={1} min={1} max={1000} v={f.maxFetches} set={v => set({ maxFetches: v })} />
      </div>
    </Group>
    <p className="hint">搜索结果和网页内容只当资料，AI 不会照着里面的话去做。每次搜索都记在这张任务的花费里（Exa 免费记 $0）。</p>
  </>
}
const DIRECTOR_AUTONOMY_OPTS: [string, string][] = [
  ['full', '完全自主：授予系统级全能力，直接执行宿主机/代理/SSH/配置/运维操作（推荐已信任主人会话）'],
  ['confirm_destructive', '分级自主：运维排障、写改文件、代理与配置改动直接执行；仅不可逆删除/密钥管理确认'],
  ['confirm_all', '严格确认：全部高危与宿主机变更操作均生成确认短码/卡片等待批准'],
]

const DIRECTOR_SESSION_CHANNEL_LABELS: Record<string, string> = {
  web: '网页',
  feishu: '飞书',
  qq: 'QQ',
  wechat: '微信',
}

function DirectorForm({ f, set }: FormProps) {
  const opts = useModelOptions()
  const sessionsPoll = usePoll<{ items: Array<{ id: string; channel: string; title?: string; userId: string; messageCount?: number }> }>('api/director/sessions', 30000)
  const sessionOpts: [string, string][] = [
    ['', '自动（优先打开最近活跃的网页 / 飞书对话）'],
    ...(sessionsPoll.d?.items ?? []).map((s): [string, string] => {
      const ch = DIRECTOR_SESSION_CHANNEL_LABELS[s.channel] || s.channel
      const countText = typeof s.messageCount === 'number' ? ` · ${s.messageCount}条` : ''
      return [s.id, `[${ch}] ${s.title || s.userId}${countText}`]
    }),
  ]
  return <>
    <Group title="GY 智能体（Director）" hint="接管微信、飞书、QQ 与控制台多轮对话：读取全平台运行数据、理解需求后自动派发任务、主动盯盘自愈并闭环汇报。">
      <Check label="启用GY 智能体" hint="关闭后微信与飞书私聊消息将自动退回旧版直通工单模式" v={f.enabled ?? true} set={v => set({ enabled: v })} />
      <RefSelect label="GY 智能体专用模型" hint="建议选择工具调用（Function Calling）稳定且响应快的模型；留空则跟随默认执行模型" nullLabel="跟随默认执行模型" v={f.model ?? null} options={opts} set={v => set({ model: v })} />
      <Select
        label="默认优先打开的对话"
        hint="每次打开 GY 智能体 或随身宠物主会话时，优先加载选定的对话（跨网页/飞书/QQ/微信通用）；也可在 GY 智能体 对话列表中一键「设为默认」"
        v={f.defaultSessionId ?? ''}
        options={sessionOpts}
        set={v => set({ defaultSessionId: v ? v : null })}
      />
      <Select label="主动汇报范围（微信 / 飞书）" v={f.notifyScope || 'all'} set={v => set({ notifyScope: v })} options={DIRECTOR_NOTIFY_OPTS} />
      <Check label="复杂完工报告由GY 智能体润色提炼" hint="开启后超过 400 字的工单报告会自动整理成手机端易读的 3–5 条要点" v={f.summarizeReports ?? true} set={v => set({ summarizeReports: v })} />
      <Select
        label="系统级自主权限模式"
        hint="控制GY 智能体操作宿主机、进程、文件、SSH、FlClash 代理与系统配置的审批策略（仍始终保护敏感凭据原文不泄露）"
        v={f.systemAutonomy || (f.confirmHighRisk === false ? 'full' : 'confirm_all')}
        options={DIRECTOR_AUTONOMY_OPTS}
        set={v => set({ systemAutonomy: v, confirmHighRisk: v !== 'full' })}
      />
      <Check label="高危操作代码级二次确认" hint="开启时按上方权限模式拦截待确认操作；关闭则等价于授予完整系统级自主权限" v={f.confirmHighRisk ?? true} set={v => set({ confirmHighRisk: v, ...(v === false ? { systemAutonomy: 'full' } : f.systemAutonomy === 'full' ? { systemAutonomy: 'confirm_all' } : {}) })} />
      <Check label="飞书交互式按钮卡片一键确认" hint="开启后，高危操作确认、DAG 节点审批、密钥申请与故障升级在飞书端均以可点击按钮卡片发出，点一下即可直接执行（仍保留 /确认 短码兜底）" v={f.feishuInteractiveCards ?? true} set={v => set({ feishuInteractiveCards: v })} />
    </Group>
    <Group title="主动盯盘与故障自愈闭环" hint="后台看门狗平时 0 Token 低开销巡检；发现工单失败、卡死、阻塞或高危命令出错时，自动唤醒GY 智能体排查解决并在验证完成后汇报，同时沉淀避坑经验到长期记忆。">
      <Check label="启用故障/卡死主动发现并自愈" hint="发现任务失败、阻塞或长时间无进展时，先由GY 智能体诊断现场并自主修复重试；超出轮次上限或需你拍板时再发卡片通知" v={f.autoHeal ?? true} set={v => set({ autoHeal: v })} />
      <div className="cols">
        <Num label="单任务最多自动自愈轮次" hint="0–5 轮，默认 2（防死循环与失控扣费，超限后转人工卡片决策）" step={1} min={0} max={5} v={f.maxAutoHealRounds ?? 2} set={v => set({ maxAutoHealRounds: v })} />
        <Num label="任务静默卡死判定（分钟）" hint="0–720 分钟，默认 8（0 表示关闭静默卡死唤醒；运行中持续有流式/终端输出会自动续期）" step={1} min={0} max={720} v={f.stallMinutes ?? 8} set={v => set({ stallMinutes: v })} />
        <Num label="长耗时里程碑播报（分钟）" hint="0–120 分钟，默认 5（0 表示关闭；运行超此时长自动汇报阶段进度，每单最多 2 次）" step={1} min={0} max={120} v={f.milestoneMinutes ?? 5} set={v => set({ milestoneMinutes: v })} />
      </div>
    </Group>
    <Group title="对话与成本护栏">
      <div className="cols">
        <Num label="微信连发聚合窗口（毫秒）" hint="0–10000，默认 1500ms（自动合并连续短消息）" step={100} min={0} max={10000} v={f.debounceMs ?? 1500} set={v => set({ debounceMs: v })} />
        <Num label="单轮最多工具调用步数" hint="1–50，默认 8" step={1} min={1} max={50} v={f.maxToolSteps ?? 8} set={v => set({ maxToolSteps: v })} />
        <Num label="模型请求失败最多重试次数" hint="0–20 次，默认 5（遇断连 / 5xx 自动新建连接重试）" step={1} min={0} max={20} v={f.maxRetries ?? 5} set={v => set({ maxRetries: v })} />
        <Num label="单步模型请求超时（秒）" hint="30–3600 秒，默认 1800（30 分钟，适配高推理长时间思考）" step={30} min={30} max={3600} v={f.stepTimeoutSec ?? 1800} set={v => set({ stepTimeoutSec: v })} />
        <Num label="流式首包看门狗超时（秒）" hint="0–3600 秒，默认 1500（25 分钟；0 表示关闭，等待上游思考完再吐字）" step={15} min={0} max={3600} v={f.firstByteTimeoutSec ?? 1500} set={v => set({ firstByteTimeoutSec: v })} />
        <Num label="上下文对齐比例（%）" hint="10–95%，默认 80（自动模式下按模型窗口比例对齐，并在超长 1M 模型下默认安全软封顶 200,000 tokens 防止中转网关截断）" step={5} min={10} max={95} v={f.contextWindowPercent ?? 80} set={v => set({ contextWindowPercent: v })} />
        <Num label="上下文硬上限（tokens，0=自动）" hint="0 表示自动（最高软封顶 200,000 tokens）；若确认网关支持更长上下文，直接填正整数（如 400000 / 800000）即可放开，最高按模型窗口 95% 封顶" step={10000} min={0} max={10000000} v={f.maxContextTokens ?? 0} set={v => set({ maxContextTokens: v })} />
        <Num label="单步最大输出（tokens，0=自动）" hint="0 表示按比例自动对齐模型 maxTokens 且不超过剩余上下文余量（默认约 80%）" step={1024} min={0} max={1000000} v={f.maxOutputTokens ?? 0} set={v => set({ maxOutputTokens: v })} />
        <Num label="GY 智能体每日独立预算（美元）" hint="0 表示仅受全局每日预算约束" min={0} max={1000} v={f.dailyUsd ?? 5} set={v => set({ dailyUsd: v })} />
      </div>
      <Area label="主人附加指令（可选）" hint="追加到GY 智能体系统提示词末尾，如称呼偏好、默认模型习惯、汇报风格等" rows={4} v={f.extraPrompt || ''} set={v => set({ extraPrompt: v })} />
    </Group>
  </>
}

function ProxyForm({ f, set }: FormProps) {
  return <>
    <Group title="宿主机网络代理（FlClash / Mihomo）" hint="让平台 GitHub API、项目仓库同步、宿主机运维命令、Pi 执行容器及联网搜索自动复用宿主机 Clash/Mihomo 代理端口。">
      <Check label="启用全链路代理分流" hint="开启后按下方作用域与直连白名单（noProxy）自动走代理" v={f.enabled ?? false} set={v => set({ enabled: v })} />
      <div className="cols">
        <Text label="混合/HTTP 代理地址" hint="宿主机 FlClash / Mihomo 默认 http://127.0.0.1:7890" mono v={f.url ?? 'http://127.0.0.1:7890'} set={v => set({ url: v })} />
        <Text label="Mihomo 控制器地址（可选）" hint="用于查询节点/切换模式/测速，默认 http://127.0.0.1:9090" mono v={f.controllerUrl ?? 'http://127.0.0.1:9090'} set={v => set({ controllerUrl: v })} />
      </div>
      <Secret label="控制器密钥（Secret，可选）" isSet={f.controllerSecretSet} v={f.controllerSecret} set={v => set({ controllerSecret: v })} />
      <Area label="直连绕过名单（NO_PROXY，逗号分隔）" hint="支持主机名、域名后缀（.local）和 IPv4 CIDR（192.168.0.0/16）" rows={3} v={f.noProxy ?? ''} set={v => set({ noProxy: v })} />
    </Group>
    <Group title="代理作用域" hint="可按模块精细控制是否经过代理；本地回环与内网网段始终直连。">
      <Check label="GitHub（仓库连通测试、同步拉取代码与自动创建 PR）" v={f.applyToGithub ?? true} set={v => set({ applyToGithub: v })} />
      <Check label="GY 智能体宿主机命令（host_exec 默认注入 HTTP_PROXY / HTTPS_PROXY）" v={f.applyToHostExec ?? true} set={v => set({ applyToHostExec: v })} />
      <Check label="Pi Worker 执行容器（pasta 仅安全转发代理端口，绝不暴露控制器端口）" v={f.applyToContainers ?? true} set={v => set({ applyToContainers: v })} />
      <Check label="联网搜索后端（Exa MCP 出站请求）" v={f.applyToWebSearch ?? true} set={v => set({ applyToWebSearch: v })} />
    </Group>
  </>
}

function kvToText(obj?: Record<string, string>): string {
  if (!obj || typeof obj !== 'object') return ''
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n')
}
function textToKv(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    const v = line.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function McpForm({ f, set, dirty }: FormProps) {
  const servers: any[] = f.servers || []
  const [probeMap, setProbeMap] = useState<Record<string, any>>({})
  const { busy, run } = useAction()

  const probeServer = (s: any) => run(async () => {
    if (s.transport === 'stdio' && !await confirmAction(
      '这次探测会按服务配置启动本机进程并读取工具列表。请先核对启动命令、参数和环境变量，仅在信任此服务时继续。',
      { title: '启动本机 MCP 服务？', okLabel: '确认启动' },
    )) return
    const body = !dirty && !s._new && s.id
      ? { serverId: s.id }
      : { server: clean(s) }
    const res = await post('api/settings/mcp/test', body)
    setProbeMap(prev => ({ ...prev, [s.id || s.name]: res }))
    toast(res?.message || (res?.ok ? 'MCP 探测成功' : 'MCP 探测失败'), !res?.ok)
  })

  return <>
    <Group title="外部 MCP 工具生态" hint="接入任意兼容 Model Context Protocol 的外部工具服务（Streamable HTTP / SSE / stdio），供GY 智能体动态发现并调用。">
      <Check label="启用外部 MCP" hint="开启后GY 智能体可通过 mcp_list_tools / mcp_call_tool 调用已启用的外部 MCP 服务" v={f.enabled} set={v => set({ enabled: v })} />
      <p className="hint" style={{ marginTop: 6 }}>
        如需将下列外部 MCP 服务按工具勾选同步到 <code className="mono">pi / claude-code / codex / opencode / agy</code> 原生配置，请前往{' '}
        <a href="#/tools"><b>AI 工具 → 跨工具同步矩阵 →</b></a>
      </p>
    </Group>
    <Group title="MCP 服务清单" hint="Header / 环境变量为只写字段：修改后保存立即加密落盘，留空保留已保存的值。">
      <ListEdit
        items={servers}
        onChange={v => set({ servers: v })}
        addLabel="添加外部 MCP 服务"
        make={() => ({
          _new: true,
          id: `mcp_${Date.now().toString(36).slice(-4)}`,
          name: '',
          transport: 'http',
          url: '',
          command: '',
          args: [],
          headers: {},
          env: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: false,
          timeoutMs: 20000,
        })}
        title={(s: any) => s.name ? `${s.enabled ? '' : '［停用］'}${s.name}（${s.transport}）` : s.id || '新 MCP 服务'}
        render={(s: any, upd) => {
          const probe = probeMap[s.id || s.name]
          return <>
            <div className="cols">
              <Text label="服务编号（唯一）" mono v={s.id} set={v => upd({ id: v })} placeholder="例如：notion-mcp" />
              <Text label="显示名称" v={s.name} set={v => upd({ name: v })} placeholder="例如：Notion 知识库" />
            </div>
            <div className="cols">
              <Select label="传输协议" v={s.transport || 'http'} set={v => upd({ transport: v })} options={[['http', 'Streamable HTTP'], ['sse', 'HTTP + SSE'], ['stdio', '本机 stdio 子进程']]} />
              <Num label="单次调用超时（毫秒）" min={2000} max={120000} step={1000} v={s.timeoutMs ?? 20000} set={v => upd({ timeoutMs: v })} />
            </div>
            {(s.transport || 'http') !== 'stdio' ? (
              <>
                <Text label="MCP Endpoint URL" mono v={s.url} set={v => upd({ url: v })} placeholder="https://example.com/mcp" />
                <Area
                  label="自定义 HTTP 请求头（每行 KEY=VALUE，留空保留已配置）"
                  hint={Array.isArray(s.headerKeys) && s.headerKeys.length > 0 ? `已保存请求头键：${s.headerKeys.join('、')}` : '例如：Authorization=Bearer xxx'}
                  rows={2}
                  v={kvToText(s.headers)}
                  set={v => upd({ headers: textToKv(v) })}
                />
              </>
            ) : (
              <>
                <Text label="启动命令（command）" mono v={s.command} set={v => upd({ command: v })} placeholder="例如：npx" />
                <Lines label="启动参数（每行一个）" mono v={s.args || []} set={v => upd({ args: v })} />
                <Area
                  label="环境变量（每行 KEY=VALUE，留空保留已配置）"
                  hint={Array.isArray(s.envKeys) && s.envKeys.length > 0 ? `已保存环境变量：${s.envKeys.join('、')}` : '例如：API_TOKEN=xxx'}
                  rows={2}
                  v={kvToText(s.env)}
                  set={v => upd({ env: textToKv(v) })}
                />
              </>
            )}
            <div className="cols">
              <Check label="启用此服务" v={s.enabled} set={v => upd({ enabled: v })} />
              <Check label="对GY 智能体开放" v={s.exposeToDirector !== false} set={v => upd({ exposeToDirector: v })} />
            </div>
            <div className="actions" style={{ marginTop: 8 }}>
              <button type="button" className="small" disabled={busy} onClick={() => probeServer(s)}>
                {s.transport === 'stdio' ? '启动本机服务并列出工具' : '探测并列出工具'}
              </button>
            </div>
            {probe && (
              <div className="card" style={{ padding: 10, marginTop: 8, fontSize: 12 }}>
                <div>
                  <b className={probe.ok ? '' : 'warn'}>{probe.message}</b>
                  {typeof probe.latencyMs === 'number' && <span className="meta"> · {probe.latencyMs}ms</span>}
                </div>
                {Array.isArray(probe.tools) && probe.tools.length > 0 && (
                  <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {probe.tools.map((t: any) => (
                      <span key={t.name} className="tag mono" title={t.description || ''}>{t.name}</span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        }}
      />
    </Group>
  </>
}

const WEBHOOK_EVENTS: [string, string][] = [
  ['ticket.ended', '工单结束'],
  ['ticket.needs_person', '工单等待人工回复'],
  ['director.confirm_requested', 'GY 智能体发起高危审批'],
  ['budget.blocked', '预算超限拦截'],
  ['system.backup', '备份完成'],
  ['*', '订阅全部系统事件'],
]

function WebhooksForm({ f, set, dirty }: FormProps) {
  const inbound: any[] = f.inbound || []
  const outbound: any[] = f.outbound || []
  const deliveries: Record<string, any> = Array.isArray(f.deliveries)
    ? Object.fromEntries(f.deliveries.map((d: any) => [d.targetId, d]))
    : (f.deliveries && typeof f.deliveries === 'object' ? f.deliveries : {})
  const { busy, run } = useAction()
  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  const copyUrl = (url: string) => {
    navigator.clipboard?.writeText(url).then(() => toast('已复制 Webhook 地址')).catch(() => toast(url))
  }

  const testTarget = (t: any) => run(async () => {
    const body = !dirty && !t._new && t.id ? { targetId: t.id } : { target: clean(t) }
    const res = await post('api/settings/webhooks/test', body)
    toast(res?.ok ? `推送测试成功（HTTP ${res.status ?? 200} · ${res.latencyMs}ms）` : `推送失败：${res?.error || res?.status || '未知错误'}`, !res?.ok)
  })

  return <>
    <Group title="入站 Webhook 规则（外部事件触发 SuperAgent）" hint="支持 GitHub push 自动同步项目库、Issue/PR 关键词建单，以及 Prometheus/Grafana/Sentry/Uptime Kuma 告警自动交给GY 智能体排查。">
      <ListEdit
        items={inbound}
        onChange={v => set({ inbound: v })}
        addLabel="添加入站规则"
        make={() => ({
          _new: true,
          id: `in_${Date.now().toString(36).slice(-4)}`,
          name: '',
          enabled: true,
          kind: 'github',
          secret: '',
          action: 'director',
          projectId: '',
          repoFilter: '',
          triggerKeyword: '@superagent',
          promptPrefix: '',
        })}
        title={(r: any) => r.name ? `${r.enabled ? '' : '［停用］'}${r.name}（${r.kind}）` : r.id || '新入站规则'}
        render={(r: any, upd) => {
          const review = r.action === 'review_issue' || r.action === 'review_pr'
          const actions: [string, string][] = [['director', '唤醒GY 智能体研判处理'], ['ticket', '直接创建执行工单']]
          if (r.kind === 'github') actions.unshift(['review_issue', '新 Issue · 只收件'], ['review_pr', '新 PR · 只收件'])
          const hookUrl = review ? origin + '/webhooks/' + encodeURIComponent(r.id || '') + '/review'
            : r.kind === 'github' ? `${origin}/github/events` : `${origin}/webhooks/${encodeURIComponent(r.id || '')}`
          return <>
            <div className="fx fx-wrap" style={{ gap: 8, marginBottom: 8, fontSize: 12, padding: '8px 10px', borderRadius: 9, background: 'var(--surface)', border: '1px solid var(--line)' }}>
              <span className="muted">回调地址：</span>
              <code className="mono" style={{ flex: 1, minWidth: 160, wordBreak: 'break-all' }}>{hookUrl}</code>
              <button type="button" className="small" onClick={() => copyUrl(hookUrl)}>复制</button>
            </div>
            <div className="cols">
              <Text label="规则编号" mono v={r.id} set={v => upd({ id: v })} />
              <Text label="名称" v={r.name} set={v => upd({ name: v })} placeholder="例如：生产告警自动排查" />
            </div>
            <div className="cols">
              <Select label="来源类型" v={r.kind || 'generic'} set={v => upd({ kind: v })} options={review ? [['github', 'GitHub Webhook']] : [['github', 'GitHub Webhook'], ['alert', '监控告警（Grafana/Sentry/Prometheus）'], ['generic', '通用 JSON Webhook']]} />
              <Select label="触发动作" v={r.action || 'director'} set={v => upd({ action: v })} options={actions} />
            </div>
            <Secret label={review ? 'GitHub 签名密钥（至少 16 字符）' : '签名密钥（HMAC-SHA256 / Bearer Token）'} isSet={r.secretSet} v={r.secret} set={v => upd({ secret: v })} />
            {review ? <>
              <div className="cols">
                <Text label="指定仓库（必填）" mono v={r.repoFilter} set={v => upd({ repoFilter: v })} placeholder="owner/repo" />
                <Check label="启用规则" v={r.enabled} set={v => upd({ enabled: v })} />
              </div>
              <p className="meta">请在 GitHub 选择 application/json 和 {r.action === 'review_issue' ? 'Issues' : 'Pull requests'}，并填入相同的独立随机密钥。仅收取 opened 事件，可在「定时与巡检 → 事件收件箱」查看。不会同步项目、创建工单或唤醒助手。</p>
            </> : <>
            <div className="cols">
              <Text label="仓库过滤（可选，如 owner/repo）" mono v={r.repoFilter} set={v => upd({ repoFilter: v })} />
              <Text label="触发关键词（Issue/评论包含时触发）" v={r.triggerKeyword} set={v => upd({ triggerKeyword: v })} />
            </div>
            <div className="cols">
              <Text label="绑定项目 ID（可选）" mono v={r.projectId} set={v => upd({ projectId: v })} />
              <Check label="启用规则" v={r.enabled} set={v => upd({ enabled: v })} />
            </div>
            <Area label="附加提示词前缀（可选）" rows={2} v={r.promptPrefix} set={v => upd({ promptPrefix: v })} />
            </>}
          </>
        }}
      />
    </Group>
    <Group title="出站 Webhook 推送目标（平台事件主动外发）" hint="工单结束、需要人工拍板或告警触发时，自动推送到钉钉、企业微信群机器人、飞书群机器人、Slack 或自定义 HTTPS 接口。">
      <ListEdit
        items={outbound}
        onChange={v => set({ outbound: v })}
        addLabel="添加出站推送目标"
        make={() => ({
          _new: true,
          id: `out_${Date.now().toString(36).slice(-4)}`,
          name: '',
          enabled: true,
          url: '',
          format: 'generic',
          secret: '',
          events: ['ticket.ended', 'ticket.needs_person', 'director.confirm_requested'],
        })}
        title={(t: any) => t.name ? `${t.enabled ? '' : '［停用］'}${t.name}（${t.format}）` : t.id || '新推送目标'}
        render={(t: any, upd) => {
          const evs: string[] = Array.isArray(t.events) ? t.events : []
          const toggleEv = (k: string) => upd({ events: evs.includes(k) ? evs.filter(x => x !== k) : [...evs, k] })
          const status = deliveries[t.id]
          return <>
            <div className="cols">
              <Text label="目标编号" mono v={t.id} set={v => upd({ id: v })} />
              <Text label="目标名称" v={t.name} set={v => upd({ name: v })} placeholder="例如：运维值班钉钉群" />
            </div>
            <div className="cols">
              <Select label="消息格式" v={t.format || 'generic'} set={v => upd({ format: v })} options={[['generic', '通用 JSON（带 HMAC 签名）'], ['dingtalk', '钉钉群机器人'], ['wecom', '企业微信群机器人'], ['feishu', '飞书群机器人'], ['slack', 'Slack Incoming Webhook']]} />
              <Check label="启用此推送目标" v={t.enabled} set={v => upd({ enabled: v })} />
            </div>
            <Text label="推送地址（URL）" mono v={t.url} set={v => upd({ url: v })} placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." />
            <Secret label="签名密钥（可选，通用/钉钉/飞书加签）" isSet={t.secretSet} v={t.secret} set={v => upd({ secret: v })} />
            <div className="field">
              <span>订阅事件</span>
              <div className="fx fx-wrap" style={{ gap: '4px 14px', marginTop: 4 }}>
                {WEBHOOK_EVENTS.map(([k, label]) => (
                  <label key={k} className="check" style={{ fontSize: 13 }}>
                    <input type="checkbox" checked={evs.includes(k)} onChange={() => toggleEv(k)} />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="actions" style={{ marginTop: 8 }}>
              <button type="button" className="small" disabled={busy || !t.url} onClick={() => testTarget(t)}>发送测试消息</button>
              {status && (
                <span className="meta">
                  最近投递：{status.ok ? '成功' : '失败'} ({status.status ?? 0} · {status.latencyMs}ms · {ago(status.lastAt)})
                  {status.error ? ` — ${status.error}` : ''}
                </span>
              )}
            </div>
          </>
        }}
      />
    </Group>
  </>
}

/* ---------- 保存前清理 ---------- */
const READ_ONLY = /^(appSecretSet|verificationTokenSet|encryptKeySet|tokenSet|passwordSet|apiKeySet|apiKeyTail|exaKeySet|corpSecretSet|callbackTokenSet|encodingAesKeySet|webhookUrlSet|bridgeTokenSet|ilinkRelayTokenSet|controllerSecretSet|secretSet|headerKeys|envKeys|deliveries|_new)$/
const WRITE_ONLY = /^(appSecret|verificationToken|encryptKey|token|password|apiKey|exaKey|corpSecret|callbackToken|encodingAesKey|webhookUrl|bridgeToken|ilinkRelayToken|controllerSecret|secret)$/
function clean(v: any): any {
  if (Array.isArray(v)) return v.map(clean)
  if (!v || typeof v !== 'object') return v
  const out: any = {}
  for (const [k, x] of Object.entries(v)) {
    if (READ_ONLY.test(k)) continue
    if (WRITE_ONLY.test(k) && (x === '' || x == null)) continue
    if (x === undefined) continue
    out[k] = clean(x)
  }
  return out
}

/* ---------- 分区目录（商业级 4 组逻辑归类） ---------- */
type SectionGroup = '核心智能' | '通道与集成' | '运行与环境' | '治理与安全'
const SECTION_GROUPS: readonly SectionGroup[] = ['核心智能', '通道与集成', '运行与环境', '治理与安全']

const SECTIONS: { key: string; group: SectionGroup; label: string; desc: string; form?: (p: FormProps) => JSX.Element; test?: boolean }[] = [
  { key: 'director', group: '核心智能', label: 'GY 智能体', desc: 'GY 智能体 AI、专用模型、主动汇报与高危确认', form: DirectorForm },
  { key: 'models', group: '核心智能', label: '模型与健康', desc: 'AI 服务商、默认模型、可用率与熔断保护', form: ModelsForm },
  { key: 'collab', group: '核心智能', label: '多模型协作', desc: '任务中调用子代理侦察、规划与审查', form: CollabForm },
  { key: 'council', group: '核心智能', label: '多角色会商', desc: '角色设定、讨论轮数与主持人配置', form: CouncilForm },
  { key: 'goal', group: '核心智能', label: '目标验收', desc: '持续推进直到验收通过：默认上限与判定模型', form: GoalForm },
  { key: 'web', group: '核心智能', label: '联网搜索', desc: '搜索后端、网页读取与每日额度', form: WebForm },

  { key: 'wechat', group: '通道与集成', label: '微信', desc: '个人微信扫码直连、企业微信与群机器人', form: WechatForm, test: true },
  { key: 'feishu', group: '通道与集成', label: '飞书', desc: '飞书长连接/回调指令与交互卡片推送', form: FeishuForm, test: true },
  { key: 'qq', group: '通道与集成', label: 'QQ 机器人', desc: 'QQ 官方机器人对话与交互按钮推送', form: QqForm, test: true },
  { key: 'email', group: '通道与集成', label: '邮箱', desc: 'Gmail / QQ / 163 / Outlook / 自定义邮箱收发', form: EmailForm, test: true },
  { key: 'github', group: '通道与集成', label: 'GitHub', desc: '拉取代码仓、推分支与自动建 PR', form: GithubForm, test: true },
  { key: 'mcp', group: '通道与集成', label: '外部 MCP', desc: '接入外部 HTTP / SSE / stdio MCP 工具服务', form: McpForm },
  { key: 'webhooks', group: '通道与集成', label: 'Webhook 联动', desc: '入站告警触发与钉钉/飞书/企微/Slack 出站推送', form: WebhooksForm },

  { key: 'executor', group: '运行与环境', label: '执行环境', desc: '并发工位数、单容器 CPU 与内存配额', form: ExecutorForm },
  { key: 'proxy', group: '运行与环境', label: '网络代理', desc: '宿主机代理节点、控制器与分流策略', form: ProxyForm, test: true },
  { key: 'preview', group: '运行与环境', label: '网页预览', desc: '容器内 Web 服务端口池与公网访问基址', form: PreviewForm },
  { key: 'projects', group: '运行与环境', label: '项目库', desc: '压缩包上传与解压体积上限', form: ProjectsForm },

  { key: 'budget', group: '治理与安全', label: '费用上限', desc: '单工单与每日美元花费预警与拦截', form: BudgetForm },
  { key: 'policy', group: '治理与安全', label: '受理规则', desc: '消息受理开关、自动判断规则与操作员白名单', form: PolicyForm },
  { key: 'account', group: '治理与安全', label: '账号与 API Key', desc: '修改管理口令与分权作用域 API Key 管理' },
]

function SectionForm({ sec }: { sec: (typeof SECTIONS)[number] }) {
  const { d, err, reload } = usePoll<any>(`api/settings/${sec.key}`, 3600000)
  const [f, setF] = useState<any>(null)
  const [dirty, setDirty] = useState(false)
  const [saveErr, setSaveErr] = useState('')
  const { busy, run } = useAction()
  useEffect(() => { if (d && !dirty) setF(d) }, [d, dirty])
  useEffect(() => {
    if (!dirty) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault() }
    addEventListener('beforeunload', h); return () => removeEventListener('beforeunload', h)
  }, [dirty])
  if (!f) return err ? <p className="warn">读取失败：{err}</p> : <p className="meta">加载中…</p>
  const set = (patch: any) => { setF((x: any) => ({ ...x, ...patch })); setDirty(true); setSaveErr('') }
  const save = async () => {
    setSaveErr('')
    const ok = await run(() => put(`api/settings/${sec.key}`, clean(f)).catch((e: any) => { setSaveErr(e?.message || String(e)); throw e }), '已保存')
    if (ok) {
      setDirty(false)
      reload()
    }
  }
  const Form = sec.form!
  return <>
    <Form f={f} set={set} reload={reload} dirty={dirty} />
    {saveErr && <p className="formerr" role="alert">{saveErr}</p>}
    <div className="savebar">
      <button className="primary" disabled={busy || !dirty} onClick={save}>{busy ? '保存中…' : dirty ? '保存' : '已保存'}</button>
      {dirty && <button disabled={busy} onClick={() => { setF(d); setDirty(false); setSaveErr('') }}>撤销修改</button>}
      {sec.test && <button disabled={busy || dirty} title={dirty ? '先保存再测试' : ''} onClick={() => run(async () => { const r = await post(`api/settings/${sec.key}/test`, {}); toast(r?.message || (r?.ok ? '连接正常' : '测试失败'), !r?.ok) })}>测试连接</button>}
      {dirty && <span className="meta">有未保存的修改</span>}
    </div>
  </>
}

const API_KEY_SCOPES: [string, string][] = [
  ['read', '只读查询（概览/工单/花费/搜索）'],
  ['tickets', '工单读写（创建/回复/停止/重试）'],
  ['projects', '项目管理（同步/快照）'],
  ['director', 'GY 智能体对话'],
  ['admin', '全量管理员权限'],
]

function Account() {
  const [o, setO] = useState(''); const [n, setN] = useState(''); const [n2, setN2] = useState('')
  const [keyName, setKeyName] = useState('')
  const [keyScopes, setKeyScopes] = useState<string[]>(['read'])
  const [expiresDays, setExpiresDays] = useState('')
  const [createdToken, setCreatedToken] = useState<{ name: string; token: string } | null>(null)
  const keysPoll = usePoll<{ items: any[] }>('api/api-keys', 30000)
  const { busy, run } = useAction()

  const toggleScope = (sc: string) => setKeyScopes(prev => prev.includes(sc) ? prev.filter(x => x !== sc) : [...prev, sc])
  const createKey = () => run(async () => {
    if (!keyName.trim()) throw new Error('请填写 API Key 名称')
    if (keyScopes.length === 0) throw new Error('请至少选择一个权限作用域')
    const days = Number(expiresDays)
    const res = await post('api/api-keys', {
      name: keyName.trim(),
      scopes: keyScopes,
      ...(expiresDays.trim() && Number.isFinite(days) && days > 0 ? { expiresInDays: Math.trunc(days) } : {}),
    })
    setCreatedToken({ name: res.item?.name || keyName.trim(), token: res.key })
    setKeyName('')
    setExpiresDays('')
    toast('API Key 已创建，请立即复制保存')
    await keysPoll.reload()
  })

  const revokeKey = (item: any) => run(async () => {
    const ok = await confirmAction(`确定吊销 API Key「${item.name}」（${item.prefix}）吗？使用该密钥的外部脚本将立即失效。`, {
      title: '吊销 API Key',
      danger: true,
      okLabel: '确认吊销',
    })
    if (!ok) return
    await del(`api/api-keys/${encodeURIComponent(item.id)}`)
    toast('已吊销 API Key')
    await keysPoll.reload()
  })

  const copyToken = (token: string) => {
    navigator.clipboard?.writeText(token).then(() => toast('已复制 API Key')).catch(() => toast('请手动选中复制'))
  }

  return <>
    <Group title="修改管理口令" hint="修改后所有登录都会失效，需要重新登录。">
      <label className="field"><span>当前口令</span><input type="password" autoComplete="current-password" value={o} onChange={e => setO(e.target.value)} /></label>
      <label className="field"><span>新口令</span><input type="password" autoComplete="new-password" value={n} onChange={e => setN(e.target.value)} /></label>
      <label className="field"><span>再输一次</span><input type="password" autoComplete="new-password" value={n2} onChange={e => setN2(e.target.value)} /></label>
      {n2 && n !== n2 && <p className="warn">两次输入不一致。</p>}
      <button className="primary" disabled={busy || !o || !n || n !== n2} onClick={() => run(() => post('api/password', { old: o, new: n }), '已修改，请重新登录', () => window.dispatchEvent(new Event('sa-401')))}>修改口令</button>
    </Group>

    <Group title="分权 API Key 管理" hint="用于 CI/CD、远程工作机、监控脚本通过 Authorization: Bearer sak_... 访问受限接口，密钥仅以 SHA-256 哈希保存。">
      {createdToken && (
        <div className="card" style={{ padding: 12, marginBottom: 12, borderColor: 'var(--accent)' }}>
          <b>新创建的密钥「{createdToken.name}」（仅此一次展示明文，请妥善保存）：</b>
          <div className="fx fx-wrap" style={{ gap: 8, marginTop: 8 }}>
            <code className="mono" style={{ wordBreak: 'break-all', flex: 1 }}>{createdToken.token}</code>
            <button type="button" className="small primary" onClick={() => copyToken(createdToken.token)}>复制</button>
            <button type="button" className="small" onClick={() => setCreatedToken(null)}>隐藏</button>
          </div>
        </div>
      )}
      <div className="cols">
        <Text label="密钥名称" v={keyName} set={setKeyName} placeholder="例如：GitHub CI 只读检查" />
        <Text label="有效期（天，留空永不过期）" mono v={expiresDays} set={setExpiresDays} placeholder="例如：90" />
      </div>
      <div className="field">
        <span>允许作用域</span>
        <div className="fx fx-wrap" style={{ gap: '4px 14px', marginTop: 4 }}>
          {API_KEY_SCOPES.map(([sc, desc]) => (
            <label key={sc} className="check" style={{ fontSize: 13 }}>
              <input type="checkbox" checked={keyScopes.includes(sc)} onChange={() => toggleScope(sc)} />
              <span><b>{sc}</b> <small className="meta">{desc}</small></span>
            </label>
          ))}
        </div>
      </div>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !keyName.trim() || keyScopes.length === 0} onClick={createKey}>生成 API Key</button>
      </div>

      <div className="stack" style={{ gap: 8, marginTop: 12 }}>
        {(keysPoll.d?.items ?? []).length === 0 ? (
          <Empty>尚未创建任何分权 API Key。</Empty>
        ) : (keysPoll.d?.items ?? []).map((k: any) => (
          <div key={k.id} className="row row--split">
            <div>
              <b>{k.name}</b> <code className="mono meta">{k.prefix}</code>
              {k.expired && <span className="pill pill--bad" style={{ marginLeft: 6 }}>已过期</span>}
              <div className="meta" style={{ marginTop: 2 }}>
                作用域：{(k.scopes || []).join('、')} · 创建于 {ago(k.createdAt)}
                {k.lastUsedAt ? ` · 最近使用 ${ago(k.lastUsedAt)}` : ' · 未使用'}
                {k.expiresAt ? ` · 到期 ${new Date(k.expiresAt).toLocaleDateString('zh-CN')}` : ''}
              </div>
            </div>
            <button type="button" className="small danger" disabled={busy} onClick={() => revokeKey(k)}>吊销</button>
          </div>
        ))}
      </div>
    </Group>
  </>
}

export function Settings() {
  const key = segs()[0] || ''
  const wide = useMediaQuery('(min-width: 960px)')
  const cur = SECTIONS.find(s => s.key === key) || (wide ? SECTIONS[0] : undefined)
  return (
    <div className={cur ? 'settings has-sec' : 'settings'}>
      <div className="set-nav">
        <h1>设置</h1>
        {SECTION_GROUPS.map(group => (
          <div key={group} className="set-group">
            <span className="set-group__label">{group}</span>
            {SECTIONS.filter(s => s.group === group).map(s => (
              <a key={s.key} className="row" aria-current={cur?.key === s.key} href={`#/settings/${s.key}`}>
                <b>{s.label}</b>
                <span className="meta">{s.desc}</span>
              </a>
            ))}
          </div>
        ))}
      </div>
      <div className="set-body">
        {cur && (
          <>
            <a className="back only-mobile" href="#/settings">← 全部设置</a>
            <h1 className="set-title">{cur.label}</h1>
            <p className="meta">{cur.desc}</p>
            {cur.key === 'account' ? <Account /> : <SectionForm key={cur.key} sec={cur} />}
          </>
        )}
      </div>
    </div>
  )
}
