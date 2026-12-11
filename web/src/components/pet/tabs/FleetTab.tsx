/**
 * 随身工作舱 Tab 2 — 正在运行的工位、极速原地派单、SA 后台思考与活跃 DAG（FleetTab）：
 * - 新增「原地极速派单」：不离开当前页直接选择引擎（Claude Code / Codex / AGY / Pi / OpenCode）并创建工单；
 * - 查看所有活跃工单的引擎颜色标识、当前工具步骤与费用；
 * - 原地给运行中的工作台发送 Steer（立即改向）或 Follow-up（排队追问）；
 * - 经确认弹窗安全停止工位；
 * - 围观 GY 智能体后台长思考 SSE 流（并支持一键中止或跳转主舞台）；
 * - 查看活跃 DAG 计划进度条。
 */
import { useEffect, useRef, useState } from 'react'
import { API, post } from '../../../api'
import { applyDirectorProgressStep, consumeDirectorSseResponse, type DirectorStreamStep } from '../../../director-stream'
import { classifyTool, engineMeta } from '../../../engine-meta'
import { confirmAction, toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import { recordPetBrainEvent } from '../storage'

export interface FleetTabProps {
  board?: LiveBoardSnapshot
  disabledPlugins?: ReadonlySet<string>
  onCloseDeck: () => void
}

const QUICK_ENGINES = [
  { id: 'claude-code', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'AGY' },
  { id: 'pi', label: 'Pi' },
  { id: 'opencode', label: 'OpenCode' },
] as const

function formatAge(iso?: string): string {
  if (!iso) return ''
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  return `${Math.floor(min / 60)}h${min % 60}m`
}

function jumpToDirectorSession(sessionId: string, onCloseDeck: () => void): void {
  try { sessionStorage.setItem('sa-director-open-session', sessionId) } catch { /* ignore */ }
  window.location.hash = '#/director'
  window.setTimeout(() => {
    window.dispatchEvent(new CustomEvent('sa-director-select-session', { detail: { sessionId } }))
  }, 60)
  onCloseDeck()
}

export function FleetTab({ board, disabledPlugins, onCloseDeck }: FleetTabProps) {
  const [steerOpenId, setSteerOpenId] = useState<string | null>(null)
  const [steerText, setSteerText] = useState('')
  const [steerMode, setSteerMode] = useState<'steer' | 'follow_up'>('steer')
  const [busyKey, setBusyKey] = useState<string | null>(null)

  // 原地极速派单状态
  const [dispatchOpen, setDispatchOpen] = useState(false)
  const [dispatchRunner, setDispatchRunner] = useState<string>('claude-code')
  const [dispatchPrompt, setDispatchPrompt] = useState('')

  // SA 后台会话实时围观流状态
  const [spectateSid, setSpectateSid] = useState<string | null>(null)
  const [spectateSteps, setSpectateSteps] = useState<DirectorStreamStep[]>([])
  const [spectateNote, setSpectateNote] = useState('')
  const seqRef = useRef(0)

  useEffect(() => {
    if (!spectateSid) {
      setSpectateSteps([])
      setSpectateNote('')
      return
    }
    const ctl = new AbortController()
    setSpectateSteps([])
    setSpectateNote('正在接入 SA 实时思考流…')

    void (async () => {
      try {
        const resp = await fetch(API(`api/director/sessions/${encodeURIComponent(spectateSid)}/stream`), {
          credentials: 'same-origin',
          headers: { Accept: 'text/event-stream' },
          signal: ctl.signal,
        })
        if (!resp.ok) {
          setSpectateNote(resp.status === 404 ? '该轮后台思考已结束' : `流接入失败 (${resp.status})`)
          return
        }
        setSpectateNote('')
        await consumeDirectorSseResponse(
          resp,
          ev => {
            if (ev.type === 'done') {
              setSpectateNote('本轮思考已完成')
            } else if (ev.type === 'error') {
              setSpectateNote(ev.message || '思考出错')
            }
            setSpectateSteps(prev => applyDirectorProgressStep(prev, ev, () => `fs_${++seqRef.current}`))
          },
          ctl.signal,
        )
      } catch (e: unknown) {
        if (!ctl.signal.aborted) {
          setSpectateNote(e instanceof Error ? e.message : '流连接中断')
        }
      }
    })()

    return () => ctl.abort()
  }, [spectateSid])

  const runningSteps = board?.runningSteps ?? []
  const stepByTicket = new Map<string, (typeof runningSteps)[number]>()
  for (const s of runningSteps) {
    if (s.id && !stepByTicket.has(s.id)) stepByTicket.set(s.id, s)
  }

  const activeTickets = (board?.open ?? []).filter(t => !t.needsPerson)
  const busySessions = board?.director?.busySessions ?? []
  const showMissions = !disabledPlugins?.has('missions')
  const activeMissions = showMissions ? (board?.missions?.active ?? []) : []

  const submitQuickDispatch = async () => {
    const prompt = dispatchPrompt.trim()
    if (!prompt || busyKey) return
    setBusyKey('quick:dispatch')
    try {
      const res = await post<{ ticket?: { id?: string }; id?: string }>('api/tickets', {
        title: prompt.slice(0, 42),
        prompt,
        runnerId: dispatchRunner,
      })
      const tid = res?.ticket?.id || res?.id
      recordPetBrainEvent('dispatch', `原地派单(${dispatchRunner})：${prompt.slice(0, 22)}`, 15)
      toast(`已通过 ${dispatchRunner} 创建工单`)
      setDispatchPrompt('')
      setDispatchOpen(false)
      if (tid) {
        window.location.hash = `#/workbench/${encodeURIComponent(tid)}`
        onCloseDeck()
      }
    } catch (e: unknown) {
      toast(`派单失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyKey(null)
    }
  }

  const sendSteer = async (ticketId: string) => {
    const text = steerText.trim()
    if (!text || busyKey) return
    setBusyKey(`steer:${ticketId}`)
    try {
      await post(`api/workbench/tickets/${encodeURIComponent(ticketId)}/steer`, { text, mode: steerMode })
      recordPetBrainEvent('intent', `工位改向：${text.slice(0, 24)}`, 10)
      toast(steerMode === 'steer' ? '已实时改向发送给工位' : '已加入排队追问队列')
      setSteerText('')
      setSteerOpenId(null)
    } catch (e: unknown) {
      toast(`发送失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyKey(null)
    }
  }

  const stopTicket = async (ticketId: string, title: string) => {
    if (busyKey) return
    const ok = await confirmAction(`确定要中止正在运行的工单「${title}」吗？`, {
      title: '停止工位确认',
      danger: true,
      okLabel: '确认停止',
    })
    if (!ok) return
    setBusyKey(`stop:${ticketId}`)
    try {
      await post(`api/tickets/${encodeURIComponent(ticketId)}/stop`, { reason: '主人在 Ghosyn 随身工作舱手动中止' })
      toast(`已请求停止「${title}」`)
    } catch (e: unknown) {
      toast(`停止失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyKey(null)
    }
  }

  const abortDirector = async (sessionId: string, title: string) => {
    if (busyKey) return
    const ok = await confirmAction(`确定中止 GY 智能体会话「${title}」的当前推理吗？`, {
      title: '中止思考确认',
      danger: true,
      okLabel: '确认中止',
    })
    if (!ok) return
    setBusyKey(`abort:${sessionId}`)
    try {
      await post(`api/director/sessions/${encodeURIComponent(sessionId)}/abort`, {})
      toast('已发送中止指令')
      if (spectateSid === sessionId) setSpectateSid(null)
    } catch (e: unknown) {
      toast(`中止失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusyKey(null)
    }
  }

  const hasAny = activeTickets.length > 0 || busySessions.length > 0 || activeMissions.length > 0
  const used = board?.slots?.used ?? 0
  const max = board?.slots?.max ?? 0

  const renderQuickDispatchCard = () => (
    <div className="ghosyn-deck__card is-accent">
      <div className="ghosyn-deck__cardhead">
        <span className="ghosyn-deck__tag is-accent">原地极速派单</span>
        <button
          type="button"
          className="ghosyn-deck__btn"
          onClick={() => setDispatchOpen(v => !v)}
        >
          {dispatchOpen ? '收起' : '展开派单'}
        </button>
      </div>
      {dispatchOpen && (
        <div className="ghosyn-deck__inlineform">
          <div className="ghosyn-deck__seg" role="group" aria-label="选择执行引擎">
            {QUICK_ENGINES.map(eng => (
              <button
                key={eng.id}
                type="button"
                className={dispatchRunner === eng.id ? 'is-on' : ''}
                onClick={() => setDispatchRunner(eng.id)}
              >
                {eng.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="ghosyn-deck__input"
            aria-label="极速派单任务描述"
            placeholder="输入要交给工作台执行的任务，回车立即发单…"
            value={dispatchPrompt}
            onChange={e => setDispatchPrompt(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void submitQuickDispatch() }}
          />
          <div className="ghosyn-deck__acts">
            <button
              type="button"
              className="ghosyn-deck__btn is-primary"
              disabled={!dispatchPrompt.trim() || busyKey === 'quick:dispatch'}
              onClick={() => void submitQuickDispatch()}
            >
              {busyKey === 'quick:dispatch' ? '派发中…' : '立即派发'}
            </button>
            <a className="ghosyn-deck__btn" href="#/new" onClick={onCloseDeck}>完整表单</a>
          </div>
        </div>
      )}
    </div>
  )

  if (!hasAny) {
    return (
      <div className="ghosyn-deck__list">
        {renderQuickDispatchCard()}
        <div className="ghosyn-deck__empty">
          <p className="ghosyn-deck__empty-title">当前没有正在运行的工位</p>
          <p className="ghosyn-deck__empty-sub">
            执行槽位 {used}/{max || 3} 全部空闲，可直接在上方极速派单或进入完整工作台。
          </p>
          <div className="ghosyn-pet__links">
            <a className="ghosyn-pet__link is-primary" href="#/workbench" onClick={onCloseDeck}>打开工作台</a>
            <a className="ghosyn-pet__link" href="#/director" onClick={onCloseDeck}>去 GY 智能体</a>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="ghosyn-deck__list">
      {renderQuickDispatchCard()}

      {/* 1. 运行中工位 */}
      {activeTickets.map(tk => {
        const step = stepByTicket.get(tk.id)
        const runnerId = step?.runnerId || (tk.runnerId as string | undefined) || (tk.runner as string | undefined)
        const meta = engineMeta(runnerId)
        const toolInfo = step?.tool ? classifyTool(step.tool) : null
        const isSteerOpen = steerOpenId === tk.id
        const age = formatAge(tk.updatedAt)

        return (
          <div key={tk.id} className="ghosyn-deck__card">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__engpill" style={{ borderColor: meta.color }}>
                <i className="ghosyn-deck__engdot" style={{ background: meta.color }} />
                {meta.short}
              </span>
              {toolInfo && <span className="ghosyn-deck__tag">{toolInfo.label}</span>}
              <span className="ghosyn-deck__meta mono">
                {age ? `${age} · ` : ''}${(tk.costUsd ?? 0).toFixed(2)}
              </span>
            </div>

            <p className="ghosyn-deck__cardtitle ellipsis" title={tk.title}>{tk.title}</p>
            {(step?.summary || tk.stageLabel) && (
              <p className="ghosyn-deck__cardtext ellipsis">{step?.summary || tk.stageLabel}</p>
            )}

            <div className="ghosyn-deck__acts">
              <button
                type="button"
                className={isSteerOpen ? 'ghosyn-deck__btn is-primary' : 'ghosyn-deck__btn'}
                onClick={() => {
                  setSteerOpenId(isSteerOpen ? null : tk.id)
                  setSteerText('')
                }}
              >
                {isSteerOpen ? '收起改向' : '实时改向'}
              </button>
              <button
                type="button"
                className="ghosyn-deck__btn is-danger"
                disabled={busyKey === `stop:${tk.id}`}
                onClick={() => void stopTicket(tk.id, tk.title)}
              >
                停止
              </button>
              <a
                className="ghosyn-deck__btn"
                href={`#/workbench/${encodeURIComponent(tk.id)}`}
                onClick={onCloseDeck}
              >
                打开
              </a>
            </div>

            {isSteerOpen && (
              <div className="ghosyn-deck__steerbox">
                <div className="ghosyn-deck__seg">
                  <button
                    type="button"
                    className={steerMode === 'steer' ? 'is-on' : ''}
                    onClick={() => setSteerMode('steer')}
                  >
                    立即改向
                  </button>
                  <button
                    type="button"
                    className={steerMode === 'follow_up' ? 'is-on' : ''}
                    onClick={() => setSteerMode('follow_up')}
                  >
                    排队追问
                  </button>
                </div>
                <input
                  type="text"
                  className="ghosyn-deck__input"
                  placeholder={steerMode === 'steer' ? '输入纠偏指令，立即注入执行流…' : '输入补充任务，当前步完成后执行…'}
                  aria-label={`给工单 ${tk.title} 发送指令`}
                  value={steerText}
                  onChange={e => setSteerText(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void sendSteer(tk.id) }}
                />
                <div className="ghosyn-deck__acts">
                  <button
                    type="button"
                    className="ghosyn-deck__btn is-primary"
                    disabled={!steerText.trim() || busyKey === `steer:${tk.id}`}
                    onClick={() => void sendSteer(tk.id)}
                  >
                    {busyKey === `steer:${tk.id}` ? '发送中…' : '发送指令'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}

      {/* 2. GY 智能体后台活跃思考 */}
      {busySessions.map(sess => {
        const watching = spectateSid === sess.sessionId
        return (
          <div key={sess.sessionId} className="ghosyn-deck__card is-accent">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-accent">SA 思考中</span>
              <span className="ghosyn-deck__meta mono">{sess.channel} · {formatAge(sess.startedAt) || '刚刚'}</span>
            </div>
            <p className="ghosyn-deck__cardtitle ellipsis">{sess.title || '后台推理会话'}</p>
            <div className="ghosyn-deck__acts">
              <button
                type="button"
                className={watching ? 'ghosyn-deck__btn is-primary' : 'ghosyn-deck__btn'}
                onClick={() => setSpectateSid(watching ? null : sess.sessionId)}
              >
                {watching ? '收起直播' : '观看思考'}
              </button>
              <button
                type="button"
                className="ghosyn-deck__btn is-danger"
                disabled={busyKey === `abort:${sess.sessionId}`}
                onClick={() => void abortDirector(sess.sessionId, sess.title)}
              >
                中止
              </button>
              <button
                type="button"
                className="ghosyn-deck__btn"
                onClick={() => jumpToDirectorSession(sess.sessionId, onCloseDeck)}
              >
                进主舞台
              </button>
            </div>
            {watching && (
              <div className="ghosyn-deck__trace">
                {spectateNote && <div className="ghosyn-deck__tracenote">{spectateNote}</div>}
                {spectateSteps.slice(-6).map(st => (
                  <div key={st.id} className={`ghosyn-deck__step is-${st.status}`}>
                    <span className="ghosyn-deck__stepdot" />
                    <span className="ellipsis">{st.summary}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}

      {/* 3. 活跃 DAG 任务计划 */}
      {activeMissions.map(ms => {
        const pct = ms.totalNodes > 0 ? Math.round((ms.doneNodes / ms.totalNodes) * 100) : 0
        return (
          <div key={ms.id} className="ghosyn-deck__card">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag">DAG 计划</span>
              <span className="ghosyn-deck__meta mono">{ms.doneNodes}/{ms.totalNodes} ({pct}%)</span>
            </div>
            <p className="ghosyn-deck__cardtitle ellipsis">{ms.title}</p>
            <div className="ghosyn-deck__bar" aria-hidden="true">
              <div className="ghosyn-deck__barfill" style={{ width: `${pct}%` }} />
            </div>
            <div className="ghosyn-deck__acts">
              <a className="ghosyn-deck__btn" href="#/missions" onClick={onCloseDeck}>打开计划编排</a>
            </div>
          </div>
        )
      })}
    </div>
  )
}
