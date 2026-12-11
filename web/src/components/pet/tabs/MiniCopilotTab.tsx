/**
 * 随身工作舱 Tab 3 — 智能上下文感知随身 GY 智能体（MiniCopilotTab）：
 * - 真正实时流式渲染 SSE `text_delta`（rAF 合批 + Markdown 排版 + 复制/转派工单快捷操作）；
 * - 本地零 Token 自然语言与斜杠命令路由（`/诊断` `/派单` `/审批` `/工作台` `/专注` `/清屏` `"切暗夜"` 等毫秒响应）；
 * - 斜杠命令 `/` 实时键盘可导航补全菜单；
 * - 自动感知当前页面路由、聚焦工单 ID 与页面划选文本；
 * - 双轨会话策略（默认复用主 Web 会话，忙碌时自动接入围观流并可一键切独立快问）；
 * - 浏览器原生语音口述输入（可用时自动启用）与会话内消息缓存无损衔接。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API, get, post } from '../../../api'
import { applyDirectorProgressStep, consumeDirectorSseResponse, type DirectorStreamStep } from '../../../director-stream'
import { Markdown, copyText, toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import {
  PET_SLASH_COMMANDS,
  buildDailyBriefing,
  extractSelectionSnippet,
  parseLocalPetIntent,
} from '../intelligence'
import {
  readCachedCopilotMessages,
  recordPetBrainEvent,
  writeCachedCopilotMessages,
  type CachedCopilotMsg,
} from '../storage'
import type { PetDeckTab, PetHealthReport, PetMode, PetPageContext } from '../types'

export interface MiniCopilotTabProps {
  board?: LiveBoardSnapshot
  health?: PetHealthReport
  pageCtx: PetPageContext
  copilotMode: 'resume_main' | 'standalone'
  onChangeCopilotMode: (mode: 'resume_main' | 'standalone') => void
  onSelectTab?: (tab: PetDeckTab) => void
  onChangeMode?: (mode: PetMode) => void
  onToggleSoundTo?: (enabled: boolean) => void
  onSelectTheme?: (mode: 'carbon' | 'obsidian' | 'light') => void
  onOpenCommandPalette?: () => void
  onNewChat?: () => void
  seedPrompt?: { id: number; text: string; autoSend?: boolean } | null
  onConsumeSeed?: () => void
  onCloseDeck: () => void
}

interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  return w.SpeechRecognition || w.webkitSpeechRecognition || null
}

export function MiniCopilotTab({
  board,
  health,
  pageCtx,
  copilotMode,
  onChangeCopilotMode,
  onSelectTab,
  onChangeMode,
  onToggleSoundTo,
  onSelectTheme,
  onOpenCommandPalette,
  onNewChat,
  seedPrompt,
  onConsumeSeed,
  onCloseDeck,
}: MiniCopilotTabProps) {
  const [attachContext, setAttachContext] = useState(true)
  const [draft, setDraft] = useState('')
  const [messages, setMessages] = useState<CachedCopilotMsg[]>(() => readCachedCopilotMessages())
  const [streamingReply, setStreamingReply] = useState('')
  const [sending, setSending] = useState(false)
  const [steps, setSteps] = useState<DirectorStreamStep[]>([])
  const [primarySessionId, setPrimarySessionId] = useState<string | null>(null)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [spectateSteps, setSpectateSteps] = useState<DirectorStreamStep[]>([])
  const [spectateNote, setSpectateNote] = useState('')
  const [slashIdx, setSlashIdx] = useState(0)
  const [selectionHint, setSelectionHint] = useState<string>(() => extractSelectionSnippet())
  const [listening, setListening] = useState(false)

  const inputRef = useRef<HTMLInputElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const speechRef = useRef<SpeechRecognitionLike | null>(null)
  const streamBufRef = useRef('')
  const streamRafRef = useRef<number | null>(null)
  const msgSeqRef = useRef(messages.length + 1)
  const stepSeqRef = useRef(0)

  const speechSupported = useMemo(() => Boolean(getSpeechRecognitionCtor()), [])

  // 持久化随身会话记录到 sessionStorage，切 Tab 不丢上下文
  useEffect(() => {
    writeCachedCopilotMessages(messages)
  }, [messages])

  // 自动滚动迷你消息流到底部
  useEffect(() => {
    if (feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight
    }
  }, [messages.length, streamingReply, steps.length])

  // 懒加载最近会话：优先遵循主人设定的默认优先打开对话，否则回退主 Web 会话
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = await get<{
          defaultSessionId?: string | null
          items?: Array<{ id: string; userId?: string; channel?: string }>
        }>('api/director/sessions?limit=20')
        if (!alive) return
        const list = res?.items ?? []
        const pinned = res?.defaultSessionId ? list.find(s => s.id === res.defaultSessionId) : undefined
        const main = pinned
          || list.find(s => s.channel === 'web' && s.userId === 'console')
          || list.find(s => s.channel === 'web')
          || list[0]
        if (main?.id) setPrimarySessionId(main.id)
      } catch { /* 无权限或离线时静默降级为自动创建会话 */ }
    })()
    return () => { alive = false }
  }, [])

  // 定时刷新当前页面选中文本感知（挂载瞬间读取）
  useEffect(() => {
    setSelectionHint(extractSelectionSnippet())
  }, [pageCtx.hash])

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

  useEffect(() => () => {
    abortRef.current?.abort()
    speechRef.current?.stop()
    if (streamRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamRafRef.current)
    }
  }, [])

  // 斜杠命令动态补全匹配
  const slashMatches = useMemo(() => {
    const trimmed = draft.trim()
    if (!trimmed.startsWith('/')) return []
    const needle = trimmed.toLowerCase()
    return PET_SLASH_COMMANDS.filter(c =>
      c.cmd.toLowerCase().includes(needle) || c.label.toLowerCase().includes(needle),
    )
  }, [draft])

  useEffect(() => {
    setSlashIdx(0)
  }, [slashMatches.length, draft])

  const appendPair = useCallback((userText: string, assistantText: string, error = false) => {
    setMessages(prev => [
      ...prev.slice(-10),
      { id: `u_${++msgSeqRef.current}`, role: 'user', text: userText },
      { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: assistantText, error },
    ])
  }, [])

  const quickCreateTicket = useCallback(async (promptText: string) => {
    const clean = promptText.trim()
    if (!clean) return
    try {
      const res = await post<{ ticket?: { id?: string }; id?: string }>('api/tickets', {
        title: clean.slice(0, 42),
        prompt: clean,
      })
      const tid = res?.ticket?.id || res?.id
      recordPetBrainEvent('dispatch', `极速派单：${clean.slice(0, 28)}`, 15)
      toast('工单已创建并投入工作台')
      if (tid) {
        appendPair(`/派单 ${clean}`, `已为您创建工单 \`#${tid.slice(-6)}\`，点击下方跳转工作台或前往「工位」实时改向。`)
      } else {
        appendPair(`/派单 ${clean}`, '工单已创建并提交调度队列。')
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      toast(`派单失败：${msg}`, true)
      appendPair(`/派单 ${clean}`, `派单失败：${msg}`, true)
    }
  }, [appendPair])

  const sendPrompt = useCallback(async (rawText: string) => {
    const text = rawText.trim()
    if (!text || sending) return
    setDraft('')

    // 先跑零 Token 本地智能意图路由器，高频操作毫秒直达
    const intent = parseLocalPetIntent(text)
    if (intent) {
      recordPetBrainEvent('intent', intent.label, 6)
      if (intent.kind === 'clear_chat') {
        setMessages([])
        setStreamingReply('')
        setSteps([])
        toast('已清空随身对话记录')
        return
      }
      if (intent.kind === 'briefing') {
        const report = health
          ? buildDailyBriefing(board, health, pageCtx)
          : '正在等待实时态势接入，稍后再试。'
        appendPair(text, report)
        return
      }
      if (intent.kind === 'navigate') {
        appendPair(text, `已为您直达「${intent.label}」。`)
        window.location.hash = intent.href
        onCloseDeck()
        return
      }
      if (intent.kind === 'open_tab') {
        onSelectTab?.(intent.tab)
        return
      }
      if (intent.kind === 'theme') {
        onSelectTheme?.(intent.mode)
        appendPair(text, `已执行：${intent.label}。`)
        return
      }
      if (intent.kind === 'pet_mode') {
        onChangeMode?.(intent.mode)
        appendPair(text, `已执行：${intent.label}。`)
        return
      }
      if (intent.kind === 'toggle_sound') {
        onToggleSoundTo?.(intent.enabled)
        appendPair(text, `已执行：${intent.label}。`)
        return
      }
      if (intent.kind === 'open_cmd') {
        onCloseDeck()
        onOpenCommandPalette?.()
        return
      }
      if (intent.kind === 'new_chat') {
        onCloseDeck()
        onNewChat?.()
        return
      }
      if (intent.kind === 'reset_circuits') {
        try {
          await post('api/models/health/reset', {})
          recordPetBrainEvent('heal', '通过语音/指令重置全部熔断', 16)
          toast('已重置全部模型熔断器')
          appendPair(text, '已一键重置全部模型熔断状态，调用链路已恢复。')
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e)
          appendPair(text, `重置熔断失败：${msg}`, true)
        }
        return
      }
      if (intent.kind === 'quick_dispatch') {
        await quickCreateTicket(intent.prompt)
        return
      }
    }

    setSending(true)
    setSteps([])
    setStreamingReply('')
    streamBufRef.current = ''
    const userMsgId = `u_${++msgSeqRef.current}`
    setMessages(prev => [...prev.slice(-10), { id: userMsgId, role: 'user', text }])
    recordPetBrainEvent('ask', `快问 GY：${text.slice(0, 26)}`, 10)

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

    const flushStream = () => {
      streamRafRef.current = null
      setStreamingReply(streamBufRef.current)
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
            streamBufRef.current += ev.delta
            if (typeof requestAnimationFrame === 'function') {
              if (streamRafRef.current === null) {
                streamRafRef.current = requestAnimationFrame(flushStream)
              }
            } else {
              setStreamingReply(streamBufRef.current)
            }
          } else if (ev.type === 'done') {
            const resObj = ev.result as { reply?: unknown; session?: { id?: string } } | undefined
            finalReply = typeof resObj?.reply === 'string' ? resObj.reply : streamBufRef.current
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

      if (streamRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(streamRafRef.current)
        streamRafRef.current = null
      }
      setStreamingReply('')

      if (streamErr) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: streamErr, error: true }])
      } else if (finalReply) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: finalReply }])
      } else if (resolvedSid) {
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: '已完成处理，可在主舞台查看完整记录。' }])
      }
    } catch (e: unknown) {
      setStreamingReply('')
      if (!ctl.signal.aborted) {
        const msg = e instanceof Error ? e.message : String(e)
        setMessages(prev => [...prev, { id: `a_${++msgSeqRef.current}`, role: 'assistant', text: msg, error: true }])
      }
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      setSending(false)
    }
  }, [
    sending,
    copilotMode,
    primarySessionId,
    activeSessionId,
    attachContext,
    pageCtx,
    health,
    board,
    appendPair,
    onCloseDeck,
    onSelectTab,
    onSelectTheme,
    onChangeMode,
    onToggleSoundTo,
    onOpenCommandPalette,
    onNewChat,
    quickCreateTicket,
  ])

  // 接收拖拽文字喂食、划词快捷浮条或洞察卡片预填提示词
  useEffect(() => {
    if (!seedPrompt?.text) return
    const text = seedPrompt.text
    const shouldAuto = Boolean(seedPrompt.autoSend)
    onConsumeSeed?.()
    if (shouldAuto) {
      void sendPrompt(text)
    } else {
      setDraft(text)
      window.setTimeout(() => inputRef.current?.focus(), 40)
    }
  }, [seedPrompt, onConsumeSeed, sendPrompt])

  const abortCurrentTurn = async () => {
    const sid = activeSessionId || primarySessionId
    if (sid) {
      try {
        await post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {})
        toast('已请求中止当前推理')
      } catch { /* ignore */ }
    }
    abortRef.current?.abort()
    setStreamingReply('')
    setSending(false)
  }

  const toggleVoiceInput = () => {
    const Ctor = getSpeechRecognitionCtor()
    if (!Ctor) return
    if (listening && speechRef.current) {
      speechRef.current.stop()
      setListening(false)
      return
    }
    try {
      const rec = new Ctor()
      rec.lang = 'zh-CN'
      rec.interimResults = false
      rec.continuous = false
      rec.onresult = ev => {
        const transcript = ev.results?.[0]?.[0]?.transcript?.trim()
        if (transcript) {
          setDraft(prev => (prev ? `${prev} ${transcript}` : transcript))
          inputRef.current?.focus()
        }
      }
      rec.onerror = () => setListening(false)
      rec.onend = () => setListening(false)
      speechRef.current = rec
      setListening(true)
      rec.start()
    } catch {
      setListening(false)
    }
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

  const applySlashCommand = (cmd: (typeof PET_SLASH_COMMANDS)[number]) => {
    if (cmd.autoRun) {
      void sendPrompt(cmd.insert)
    } else {
      setDraft(cmd.insert)
      inputRef.current?.focus()
    }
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
          <span className="ellipsis">{attachContext ? `上下文：${pageCtx.pageLabel}` : '未附带页面上下文'}</span>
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
          主舞台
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

      {/* 快捷动态提问芯片（含页面选中文本感知、零 Token 体检、页面动态提问） */}
      <div className="ghosyn-copilot__chips">
        {selectionHint && (
          <button
            type="button"
            className="ghosyn-copilot__chip"
            disabled={sending || shouldSpectateMain}
            title={selectionHint}
            onClick={() => {
              const snippet = selectionHint
              setSelectionHint('')
              void sendPrompt(`请分析我刚选中的这段内容并给出处理建议：\n${snippet}`)
            }}
          >
            分析选中文本
          </button>
        )}
        <button
          type="button"
          className="ghosyn-copilot__chip is-zero"
          disabled={sending}
          onClick={() => void sendPrompt('/诊断')}
        >
          零Token体检
        </button>
        {pageCtx.quickPrompts.map(qp => (
          <button
            key={qp.label}
            type="button"
            className={qp.zeroToken ? 'ghosyn-copilot__chip is-zero' : 'ghosyn-copilot__chip'}
            disabled={sending || (shouldSpectateMain && !qp.zeroToken)}
            onClick={() => void sendPrompt(qp.prompt)}
          >
            {qp.label}
          </button>
        ))}
      </div>

      {/* 迷你对话流与实时流式回复 + 思考轨迹 */}
      {(messages.length > 0 || steps.length > 0 || streamingReply) && (
        <div ref={feedRef} className="ghosyn-copilot__feed">
          {messages.map(m => (
            <div key={m.id} className={`ghosyn-copilot__msg is-${m.role}${m.error ? ' is-err' : ''}`}>
              {m.role === 'assistant' && !m.error ? (
                <>
                  <div className="ghosyn-copilot__md"><Markdown text={m.text} /></div>
                  <div className="ghosyn-copilot__msgfoot">
                    <button
                      type="button"
                      className="ghosyn-pet__ctrlbtn"
                      onClick={() => copyText(m.text, '已复制回复')}
                    >
                      复制
                    </button>
                    <button
                      type="button"
                      className="ghosyn-pet__ctrlbtn"
                      onClick={() => void quickCreateTicket(m.text.slice(0, 600))}
                    >
                      转派工单
                    </button>
                  </div>
                </>
              ) : (
                m.text
              )}
            </div>
          ))}
          {sending && streamingReply && (
            <div className="ghosyn-copilot__msg is-assistant is-streaming">
              <div className="ghosyn-copilot__md">
                {streamingReply}
                <span className="ghosyn-copilot__cursor" aria-hidden="true" />
              </div>
            </div>
          )}
          {sending && (
            <div className="ghosyn-deck__trace">
              {steps.length === 0 ? (
                <div className="ghosyn-deck__tracenote">GY 智能体正在流式推理…</div>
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

      {/* 斜杠命令补全弹层 */}
      {slashMatches.length > 0 && !sending && (
        <div className="ghosyn-copilot__slash" role="listbox" aria-label="快捷斜杠指令">
          {slashMatches.slice(0, 6).map((item, idx) => (
            <button
              key={item.cmd}
              type="button"
              role="option"
              aria-selected={idx === slashIdx}
              className={idx === slashIdx ? 'ghosyn-copilot__slashitem is-active' : 'ghosyn-copilot__slashitem'}
              onMouseEnter={() => setSlashIdx(idx)}
              onClick={() => applySlashCommand(item)}
            >
              <strong className="mono">{item.cmd}</strong>
              <small>{item.desc}</small>
            </button>
          ))}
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
          placeholder={shouldSpectateMain ? '主会话忙碌中，可点上方「切换独立快问」或输 /诊断…' : '问 GY，或输入 /诊断 /派单 /工作台 /专注…'}
          aria-label="向 GY 智能体快问"
          disabled={shouldSpectateMain && !draft.startsWith('/')}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (slashMatches.length === 0) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setSlashIdx(i => (i + 1) % Math.min(6, slashMatches.length))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              const n = Math.min(6, slashMatches.length)
              setSlashIdx(i => (i - 1 + n) % n)
            } else if (e.key === 'Tab') {
              e.preventDefault()
              const chosen = slashMatches[slashIdx]
              if (chosen) setDraft(chosen.insert)
            }
          }}
        />
        {speechSupported && !sending && (
          <button
            type="button"
            className={listening ? 'ghosyn-deck__btn is-danger' : 'ghosyn-deck__btn'}
            aria-label={listening ? '停止语音输入' : '语音输入'}
            title={listening ? '正在听写，点击停止' : '中文语音口述指令'}
            onClick={toggleVoiceInput}
          >
            {listening ? '听写中' : '语音'}
          </button>
        )}
        {sending ? (
          <button type="button" className="ghosyn-deck__btn is-danger" onClick={() => void abortCurrentTurn()}>
            停止
          </button>
        ) : (
          <button
            type="submit"
            className="ghosyn-deck__btn is-primary"
            disabled={(shouldSpectateMain && !draft.trim().startsWith('/')) || !draft.trim()}
          >
            发送
          </button>
        )}
      </form>
    </div>
  )
}
