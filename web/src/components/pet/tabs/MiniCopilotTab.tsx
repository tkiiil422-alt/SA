/**
 * 随身工作舱 Tab 3 — 上下文感知随身 SA 助手（MiniCopilotTab）：
 * - 自动感知当前页面路由与聚焦工单 ID，提供可开关的「页面上下文胶囊」并透传给 `POST /api/director/chat/stream`
 * - 双轨会话策略（已确认方案 A）：
 *   1. 默认复用主 Web 会话（`userId: 'console'`），在任一子页快问也能和主舞台无缝接续；
 *   2. 若主 Web 会话正在后台深度思考，自动接入 `GET /api/director/sessions/:id/stream` 实时围观流，并提供一键切换「独立快问 (`userId: 'copilot'`)」；
 * - 零 Token 快捷斜杠指令（`/状态`、`/计划`）+ 动态页面快捷提问芯片 + 拖拽文字喂食自动回填；
 * - 一键带会话/草稿无缝接力跳转 `#/director` 主舞台。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API, get, post } from '../../../api'
import { applyDirectorProgressStep, consumeDirectorSseResponse, type DirectorStreamStep } from '../../../director-stream'
import { toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import type { PetPageContext } from '../types'

interface MiniMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  error?: boolean
}

export interface MiniCopilotTabProps {
  board?: LiveBoardSnapshot
  pageCtx: PetPageContext
  copilotMode: 'resume_main' | 'standalone'
  onChangeCopilotMode: (mode: 'resume_main' | 'standalone') => void
  seedPrompt?: { id: number; text: string } | null
  onConsumeSeed?: () => void
  onCloseDeck: () => void
}

export function MiniCopilotTab({
  board,
  pageCtx,
  copilotMode,
  onChangeCopilotMode,
  seedPrompt,
  onConsumeSeed,
  onCloseDeck,
}: MiniCopilotTabProps) {
  const [attachContext, setAttachContext] = useState(true)
  const [draft, setDraft] = useState('')
  const [messages, setMessages] = useState<MiniMessage[]>([])
  const [sending, setSending] = useState(false)
  const [steps, setSteps] = useState<DirectorStreamStep[]>([])
  const [primarySessionId, setPrimarySessionId] = useState<string | null>(null)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [spectateSteps, setSpectateSteps] = useState<DirectorStreamStep[]>([])
  const [spectateNote, setSpectateNote] = useState('')

  const inputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const msgSeqRef = useRef(0)
  const stepSeqRef = useRef(0)

  // 懒加载最近 Web 会话以确定默认主会话 ID
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = await get<{ items?: Array<{ id: string; userId?: string; channel?: string }> }>('api/director/sessions?channel=web&limit=8')
        if (!alive) return
        const list = res?.items ?? []
        const main = list.find(s => s.userId === 'console') || list[0]
        if (main?.id) setPrimarySessionId(main.id)
      } catch { /* 无权限或离线时静默降级为自动创建会话 */ }
    })()
    return () => { alive = false }
  }, [])

  // 接收拖拽文字喂食或外部预填提示词
  useEffect(() => {
    if (!seedPrompt?.text) return
    setDraft(seedPrompt.text)
    onConsumeSeed?.()
    window.setTimeout(() => inputRef.current?.focus(), 40)
  }, [seedPrompt, onConsumeSeed])

  // 检测主 Web 会话是否正在后台思考
  const busyPrimary = useMemo(() => {
    const list = board?.director?.busySessions ?? []
    if (primarySessionId) {
      return list.find(s => s.sessionId === primarySessionId) ?? null
    }
    return list.find(s => s.channel === 'web') ?? null
  }, [board?.director?.busySessions, primarySessionId])

  const shouldSpectateMain = copilotMode === 'resume_main' && Boolean(busyPrimary) && !sending

  // 当主会话忙碌且处于复用主会话模式时，自动挂载实时围观流
  useEffect(() => {
    if (!shouldSpectateMain || !busyPrimary) {
      setSpectateSteps([])
      setSpectateNote('')
      return
    }
    const ctl = new AbortController()
    setSpectateSteps([])
    setSpectateNote('主会话正在后台思考，已自动接入实时流…')
    void (async () => {
      try {
        const resp = await fetch(API(`api/director/sessions/${encodeURIComponent(busyPrimary.sessionId)}/stream`), {
          credentials: 'same-origin',
          headers: { Accept: 'text/event-stream' },
          signal: ctl.signal,
        })
        if (!resp.ok) {
          setSpectateNote(resp.status === 404 ? '后台思考已完成，现在可直接发问' : `围观流连接失败 (${resp.status})`)
          return
        }
        setSpectateNote('')
        await consumeDirectorSseResponse(
          resp,
          ev => {
            if (ev.type === 'done') setSpectateNote('主会话已完成本轮回复')
            setSpectateSteps(prev => applyDirectorProgressStep(prev, ev, () => `ms_${++stepSeqRef.current}`))
          },
          ctl.signal,
        )
      } catch (e: unknown) {
        if (!ctl.signal.aborted) {
          setSpectateNote(e instanceof Error ? e.message : '流中断')
        }
      }
    })()
    return () => ctl.abort()
  }, [shouldSpectateMain, busyPrimary])

  useEffect(() => () => { abortRef.current?.abort() }, [])

  const sendPrompt = useCallback(async (rawText: string) => {
    const text = rawText.trim()
    if (!text || sending) return
    setDraft('')
    setSending(true)
    setSteps([])
    const userMsgId = `u_${++msgSeqRef.current}`
    setMessages(prev => [...prev.slice(-8), { id: userMsgId, role: 'user', text }])

    const ctl = new AbortController()
    abortRef.current = ctl

    const body: Record<string, unknown> = {
      text,
      channel: 'web',
      userId: copilotMode === 'standalone' ? 'copilot' : 'console',
    }
    if (copilotMode === 'resume_main' && primarySessionId) {
      body.sessionId = primarySessionId
    } else if (copilotMode === 'standalone' && activeSessionId && activeSessionId !== primarySessionId) {
      body.sessionId = activeSessionId
    }
    if (attachContext) {
      body.context = {
        ...(pageCtx.focusedTicketId ? { focusTicketId: pageCtx.focusedTicketId } : {}),
        pageRoute: pageCtx.routeKey,
        pageLabel: pageCtx.pageLabel,
      }
    }

    try {
      const resp = await fetch(API('api/director/chat/stream'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          Accept: 'text/event-stream',
          'x-sa-request': '1',
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      })
      if (!resp.ok) {
        let errText = `请求失败 (${resp.status})`
        try {
          const j = await resp.json() as { message?: string }
          if (j?.message) errText = j.message
        } catch { /* ignore */ }
        throw new Error(errText)
      }

      let finalReply = ''
      let streamedText = ''
      let resolvedSid = ''
      let streamErr = ''

      await consumeDirectorSseResponse(
        resp,
        ev => {
          if (ev.type === 'start') {
            resolvedSid = ev.sessionId
            setActiveSessionId(ev.sessionId)
            if (copilotMode === 'resume_main') setPrimarySessionId(ev.sessionId)
          } else if (ev.type === 'text_delta' && ev.delta) {
            streamedText += ev.delta
          } else if (ev.type === 'done') {
            const resObj = ev.result as { reply?: unknown; session?: { id?: string } } | undefined
            finalReply = typeof resObj?.reply === 'string' ? resObj.reply : streamedText
            const sid = typeof resObj?.session?.id === 'string' ? resObj.session.id : ''
            if (sid) {
              resolvedSid = sid
              setActiveSessionId(sid)
              if (copilotMode === 'resume_main') setPrimarySessionId(sid)
            }
          } else if (ev.type === 'error') {
            streamErr = ev.message || '执行出错'
          }
          setSteps(prev => applyDirectorProgressStep(prev, ev, () => `cs_${++stepSeqRef.current}`))
        },
        ctl.signal,
      )

      if (streamErr) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: streamErr, error: true }])
      } else if (finalReply) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: finalReply }])
      } else if (resolvedSid) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: '已完成处理，可在主舞台查看完整记录。' }])
      }
    } catch (e: unknown) {
      if (!ctl.signal.aborted) {
        const msg = e instanceof Error ? e.message : String(e)
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: msg, error: true }])
      }
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      setSending(false)
    }
  }, [sending, copilotMode, primarySessionId, activeSessionId, attachContext, pageCtx])

  const abortCurrentTurn = async () => {
    const sid = activeSessionId || primarySessionId
    if (sid) {
      try {
        await post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {})
        toast('已请求中止当前推理')
      } catch { /* ignore */ }
    }
    abortRef.current?.abort()
    setSending(false)
  }

  const openInMainStage = () => {
    const sid = activeSessionId || primarySessionId || busyPrimary?.sessionId
    const pendingDraft = draft.trim()
    if (sid) {
      try { sessionStorage.setItem('sa-director-open-session', sid) } catch { /* ignore */ }
    }
    if (pendingDraft) {
      try { sessionStorage.setItem('sa-director-handoff', pendingDraft) } catch { /* ignore */ }
    }
    window.location.hash = '#/director'
    window.setTimeout(() => {
      if (sid) window.dispatchEvent(new CustomEvent('sa-director-select-session', { detail: { sessionId: sid } }))
      if (pendingDraft) window.dispatchEvent(new CustomEvent('sa-director-handoff', { detail: { text: pendingDraft } }))
    }, 60)
    onCloseDeck()
  }

  return (
    <div className="ghosyn-copilot">
      {/* 顶行：页面上下文胶囊 + 会话轨道切换 + 去主舞台 */}
      <div className="ghosyn-copilot__bar">
        <button
          type="button"
          className={attachContext ? 'ghosyn-copilot__ctx is-on' : 'ghosyn-copilot__ctx'}
          title={attachContext ? '点击取消附带当前页面上下文' : '点击附带当前页面上下文'}
          onClick={() => setAttachContext(v => !v)}
        >
          <span>📎</span>
          <span className="ellipsis">{attachContext ? pageCtx.pageLabel : '未附带页面上下文'}</span>
        </button>

        <button
          type="button"
          className="ghosyn-deck__btn"
          title={copilotMode === 'resume_main' ? '当前复用 SA 主会话；点击切换独立快问' : '当前为独立快问；点击切回复用主会话'}
          onClick={() => onChangeCopilotMode(copilotMode === 'resume_main' ? 'standalone' : 'resume_main')}
        >
          {copilotMode === 'resume_main' ? '主会话' : '独立快问'}
        </button>

        <button type="button" className="ghosyn-deck__btn" onClick={openInMainStage}>
          主舞台 ↗
        </button>
      </div>

      {/* 主会话忙碌时自动围观条 + 一键切独立快问 */}
      {shouldSpectateMain && busyPrimary && (
        <div className="ghosyn-deck__card is-accent">
          <div className="ghosyn-deck__cardhead">
            <span className="ghosyn-deck__tag is-accent">主会话思考中</span>
            <button
              type="button"
              className="ghosyn-deck__btn is-primary"
              onClick={() => onChangeCopilotMode('standalone')}
            >
              切换独立快问
            </button>
          </div>
          {spectateNote && <div className="ghosyn-deck__tracenote">{spectateNote}</div>}
          {spectateSteps.slice(-4).map(st => (
            <div key={st.id} className={`ghosyn-deck__step is-${st.status}`}>
              <span className="ghosyn-deck__stepdot" />
              <span className="ellipsis">{st.summary}</span>
            </div>
          ))}
        </div>
      )}

      {/* 快捷动态提问芯片（包含零 Token 命令与页面感知提问） */}
      <div className="ghosyn-copilot__chips">
        {pageCtx.quickPrompts.map(qp => (
          <button
            key={qp.label}
            type="button"
            className={qp.zeroToken ? 'ghosyn-copilot__chip is-zero' : 'ghosyn-copilot__chip'}
            disabled={sending || shouldSpectateMain}
            onClick={() => void sendPrompt(qp.prompt)}
          >
            {qp.label}
          </button>
        ))}
      </div>

      {/* 迷你对话流与实时思考轨迹 */}
      {(messages.length > 0 || steps.length > 0) && (
        <div className="ghosyn-copilot__feed">
          {messages.map(m => (
            <div key={m.id} className={`ghosyn-copilot__msg is-${m.role}${m.error ? ' is-err' : ''}`}>
              {m.text}
            </div>
          ))}
          {sending && (
            <div className="ghosyn-deck__trace">
              {steps.length === 0 ? (
                <div className="ghosyn-deck__tracenote">SA 助手正在思考…</div>
              ) : (
                steps.slice(-5).map(st => (
                  <div key={st.id} className={`ghosyn-deck__step is-${st.status}`}>
                    <span className="ghosyn-deck__stepdot" />
                    <span className="ellipsis">{st.summary}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* 底部输入栏 */}
      <form
        className="ghosyn-copilot__form"
        onSubmit={e => {
          e.preventDefault()
          void sendPrompt(draft)
        }}
      >
        <input
          ref={inputRef}
          type="text"
          className="ghosyn-deck__input"
          placeholder={shouldSpectateMain ? '主会话忙碌中，可点上方「切换独立快问」…' : '问 SA 助手，或输入 /状态 /计划…'}
          aria-label="向 SA 助手快问"
          disabled={shouldSpectateMain}
          value={draft}
          onChange={e => setDraft(e.target.value)}
        />
        {sending ? (
          <button type="button" className="ghosyn-deck__btn is-danger" onClick={() => void abortCurrentTurn()}>
            停止
          </button>
        ) : (
          <button
            type="submit"
            className="ghosyn-deck__btn is-primary"
            disabled={shouldSpectateMain || !draft.trim()}
          >
            发送
          </button>
        )}
      </form>
    </div>
  )
}
