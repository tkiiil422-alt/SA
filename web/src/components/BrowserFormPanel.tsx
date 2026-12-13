import { useEffect, useRef, useState } from 'react'
import { post } from '../api'
import './BrowserFormPanel.css'

type Draft = {
  draftId: string
  origin: string
  path: string
  fields: { label: string; text: string }[]
  expires: number
}

// Separate from chat: the one-use draft identifier never goes to the assistant.
export function BrowserFormPanel({ sessionId, runId, refresh }: {
  sessionId: string; runId: string; refresh: () => void
}) {
  const [draft, setDraft] = useState<Draft>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController>()
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    setProblem('')
    setBusy(false)
    setDraft(undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = new AbortController()
    pending.current = read
    void post<Draft>('api/browser/form', { sessionId, runId, action: 'preview' }, { signal: read.signal })
      .then(result => {
        if (read.signal.aborted) return
        if (!result?.draftId || !result.fields?.length) throw new Error()
        setDraft(result)
        timer = setTimeout(() => {
          setProblem('草稿已过期，请重新读取网页。')
          setDraft(undefined)
          refreshRef.current()
        }, Math.max(1, result.expires - Date.now()))
      }).catch(() => {
        if (!read.signal.aborted) {
          setProblem('无法核对表单。请检查站点、页面和控制台连接。')
          refreshRef.current()
        }
      }).finally(() => { if (pending.current === read) pending.current = undefined })
    return () => { clearTimeout(timer); read.abort(); pending.current?.abort(); pending.current = undefined }
  }, [sessionId, runId])

  const decide = async (action: 'apply' | 'cancel') => {
    if (!draft || pending.current || busy) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setDraft(undefined)
    try {
      const result = await post<{ filled?: boolean }>('api/browser/form',
        { sessionId, runId, action, draftId: draft.draftId }, { signal: controller.signal, timeoutMs: 15000 })
      if (action === 'apply' && !result?.filled) throw new Error()
    } catch {
      if (!controller.signal.aborted) setProblem('操作结果未确认。请检查原窗口，不要重复操作。')
    } finally {
      if (!controller.signal.aborted) { setBusy(false); refreshRef.current() }
      if (pending.current === controller) pending.current = undefined
    }
  }

  return <section className="dir-browser-draft" aria-label="表单草稿" aria-busy={busy}>
    {problem ? <p role="alert">{problem}</p> : !draft
      ? <p role="status">{busy ? '正在核对页面…' : '正在检查草稿…'}</p>
      : <>
        <header><b>核对草稿</b><span>未填入 · 未提交</span></header>
        <div className="dir-browser-draft__target" dir="ltr">{draft.origin}{draft.path}</div>
        <dl>{draft.fields.map(field => <div key={field.label}>
          <dt>{field.label}</dt><dd dir="auto">{field.text}</dd>
        </div>)}</dl>
        <p>填入后由你检查并提交。部分网站可能自动保存，请勿填写敏感信息。</p>
        <footer>
          <button type="button" className="ghost small" onClick={() => void decide('cancel')}>放弃草稿</button>
          <button type="button" className="primary small" onClick={() => void decide('apply')}>填入并接管</button>
        </footer>
      </>}
  </section>
}
