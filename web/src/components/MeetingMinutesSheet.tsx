/**
 * 会议录音/纪要转写与自动拆待办/一键转工单抽屉（Meeting Minutes -> Action Items & Tickets）：
 * - 支持上传本地会议录音（.mp3 / .wav / .m4a / .ogg / .webm / .amr）离线转写或直接粘贴会议记录文本
 * - 自动提炼核心决议与责任人/截止日期/优先级行动项，支持勾选后一键批量派发执行工单
 */
import { useEffect, useState } from 'react'
import { del, get, post } from '../api'
import { Empty, Sheet, toast, useAction } from '../ui'
import '../styles/boost-features.css'

interface ActionItemView {
  id: string
  title: string
  assignee: string
  dueDate: string
  priority: 'high' | 'medium' | 'low'
  ticketPrompt: string
  dispatchedTicketId?: string | null
}

interface MeetingRecordView {
  id: string
  title: string
  transcript: string
  summary: string
  decisions: string[]
  actionItems: ActionItemView[]
  sourceFormat: string
  createdAt: string
}

const PRI_LABEL: Record<ActionItemView['priority'], string> = {
  high: '高优',
  medium: '常规',
  low: '低优',
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = String(reader.result || '')
      const idx = s.indexOf('base64,')
      resolve(idx >= 0 ? s.slice(idx + 7) : s)
    }
    reader.onerror = () => reject(new Error('读取录音文件失败'))
    reader.readAsDataURL(file)
  })
}

export function MeetingMinutesSheet({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<MeetingRecordView[]>([])
  const [title, setTitle] = useState('')
  const [transcript, setTranscript] = useState('')
  const [audioFile, setAudioFile] = useState<File | null>(null)
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const [active, setActive] = useState<MeetingRecordView | null>(null)
  const { busy, run } = useAction()

  const loadList = async () => {
    const res = await get<{ items?: MeetingRecordView[] }>('api/multimodal/meetings').catch(() => ({ items: [] }))
    const list = res?.items ?? []
    setItems(list)
    if (!active && list.length > 0) setActive(list[0]!)
  }

  useEffect(() => { void loadList() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const submitMeeting = () => {
    if (!audioFile && !transcript.trim()) {
      toast('请上传会议录音或粘贴会议记录文字', true)
      return
    }
    run(async () => {
      let audioBase64: string | undefined
      let format: string | undefined
      if (audioFile) {
        audioBase64 = await fileToBase64(audioFile)
        format = audioFile.name.split('.').pop()?.toLowerCase() || 'wav'
      }
      const res = await post<{ item?: MeetingRecordView }>('api/multimodal/meeting/transcribe', {
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(transcript.trim() ? { transcript: transcript.trim() } : {}),
        ...(audioBase64 ? { audioBase64, format } : {}),
      })
      setTitle('')
      setTranscript('')
      setAudioFile(null)
      if (res?.item) {
        setActive(res.item)
        const nextSel: Record<string, boolean> = {}
        for (const a of res.item.actionItems) nextSel[a.id] = true
        setSelected(nextSel)
      }
      await loadList()
    }, '会议纪要已提炼完成')
  }

  const dispatchChecked = (mtg: MeetingRecordView) => {
    const actionIds = mtg.actionItems.filter(a => !a.dispatchedTicketId && selected[a.id] !== false).map(a => a.id)
    if (actionIds.length === 0) {
      toast('请先勾选至少一条尚未派单的行动项', true)
      return
    }
    run(async () => {
      const res = await post<{ dispatched?: Array<{ actionId: string; ticketId: string }>; item?: MeetingRecordView }>(
        `api/multimodal/meetings/${encodeURIComponent(mtg.id)}/dispatch`,
        { actionIds },
      )
      if (res?.item) setActive(res.item)
      await loadList()
      toast(`已批量派发 ${res?.dispatched?.length ?? actionIds.length} 张执行工单`)
    })
  }

  const removeMeeting = (id: string) => {
    run(async () => {
      await del(`api/multimodal/meetings/${encodeURIComponent(id)}`)
      if (active?.id === id) setActive(null)
      await loadList()
    }, '已删除会议纪要')
  }

  return (
    <Sheet title="会议录音/纪要转写与一键拆待办" onClose={onClose} wide>
      <div className="boost-card" style={{ marginBottom: 14 }}>
        <b>新建会议纪要转写与行动项拆解</b>
        <label className="field">
          <span>会议主题（可选）</span>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：周三版本评审会" />
        </label>
        <label className="field">
          <span>上传会议录音文件（可选，本地 Whisper 离线转写）</span>
          <input type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm,.amr,.silk" onChange={e => setAudioFile(e.target.files?.[0] ?? null)} />
        </label>
        <label className="field">
          <span>或直接粘贴会议讨论记录 / 速记正文</span>
          <textarea
            rows={4}
            value={transcript}
            onChange={e => setTranscript(e.target.value)}
            placeholder="例如：决定采用 SQLite FTS5 检索方案。由张三负责明天前完成前端交互改造。紧急需要李四今天排查网关超时。"
          />
        </label>
        <div className="actions">
          <button type="button" className="primary small" disabled={busy} onClick={submitMeeting}>
            {busy ? '正在转写与拆解…' : '提炼决策与行动待办'}
          </button>
        </div>
      </div>

      {active && (
        <div className="boost-card" style={{ marginBottom: 14, borderColor: 'var(--accent, #0f8a68)' }}>
          <div className="boost-card__head">
            <b>{active.title}</b>
            <span className="meta">{active.decisions.length} 项决策 · {active.actionItems.length} 项行动待办</span>
          </div>
          <p className="boost-card__desc">{active.summary}</p>
          {active.decisions.length > 0 && (
            <div>
              <b style={{ fontSize: 13 }}>核心决议</b>
              <ul style={{ margin: '4px 0 8px', paddingLeft: 18 }}>
                {active.decisions.map((d, i) => <li key={i} style={{ fontSize: 13 }}>{d}</li>)}
              </ul>
            </div>
          )}
          <div>
            <b style={{ fontSize: 13 }}>行动待办（勾选后可一键转为 GY 智能体执行工单）</b>
            <div className="list" style={{ marginTop: 6 }}>
              {active.actionItems.map(a => (
                <label key={a.id} className="row row--split" style={{ alignItems: 'center' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      disabled={Boolean(a.dispatchedTicketId)}
                      checked={!a.dispatchedTicketId && selected[a.id] !== false}
                      onChange={e => setSelected(prev => ({ ...prev, [a.id]: e.target.checked }))}
                    />
                    <span>
                      <b>{a.title}</b>
                      <div className="meta">
                        负责人：{a.assignee} · 截止：{a.dueDate} · 优先级：{PRI_LABEL[a.priority]}
                        {a.dispatchedTicketId ? <> · <a href={`#/tickets/${encodeURIComponent(a.dispatchedTicketId)}`}>已转工单 {a.dispatchedTicketId} →</a></> : null}
                      </div>
                    </span>
                  </span>
                  <span className="boost-badge" data-tone={a.dispatchedTicketId ? 'ok' : a.priority === 'high' ? 'bad' : undefined}>
                    {a.dispatchedTicketId ? '已派单' : PRI_LABEL[a.priority]}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button type="button" className="primary small" disabled={busy} onClick={() => dispatchChecked(active)}>
              一键批量转为执行工单
            </button>
          </div>
        </div>
      )}

      <div>
        <b style={{ fontSize: 13 }}>历史会议纪要（{items.length}）</b>
        {items.length === 0 ? (
          <Empty>暂无历史会议纪要。</Empty>
        ) : (
          <div className="list" style={{ marginTop: 6 }}>
            {items.map(m => (
              <div key={m.id} className="row row--split">
                <button type="button" className="ghost small" style={{ textAlign: 'left', flex: 1 }} onClick={() => setActive(m)}>
                  <b>{m.title}</b> <span className="meta">· {m.actionItems.length} 项待办</span>
                </button>
                <button type="button" className="ghost small danger" disabled={busy} onClick={() => removeMeeting(m.id)}>删除</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  )
}
