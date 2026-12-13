import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { get, post } from '../api'
import { Sheet } from '../ui'

type Entry = { name: string; origin: string }
type Choice = Entry & { ref: string }
type Receipt = Entry & { id: string; sha256: string; size: number; expiresAt: number }
type FileList = { choices: Choice[]; items: Receipt[] }
type Props = { sessionId: string; runId?: string }

export function BrowserDownloads({ sessionId, runId }: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button className="ghost small" type="button" onClick={() => setOpen(true)}>浏览器文件</button>
    {open && createPortal(<Drawer key={sessionId + ':' + (runId || '')} sessionId={sessionId} runId={runId}
      onClose={() => setOpen(false)} />, document.body)}
  </>
}

function Drawer({ sessionId, runId, onClose }: Props & { onClose: () => void }) {
  const [data, setData] = useState<FileList>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState('')
  const current = useRef<AbortController>()
  const path = 'api/browser/files?sessionId=' + encodeURIComponent(sessionId)
  const load = async (action?: 'scan' | 'save', ref?: string) => {
    if (current.current) return
    const ctl = current.current = new AbortController()
    setBusy(ref || 'load')
    setError('')
    setNotice('')
    try {
      const result = action
        ? await post<FileList>('api/browser/files', { action, sessionId, runId, ref }, { signal: ctl.signal, timeoutMs: 25000 })
        : await get<FileList>(path + (runId ? '&runId=' + encodeURIComponent(runId) : ''), ctl.signal)
      if (ctl.signal.aborted) return
      if (!Array.isArray(result?.items) || !Array.isArray(result?.choices)) throw new Error()
      setData(result)
      if (action === 'save') setNotice('已存入本对话，请在下方领取文件。')
    } catch {
      if (ctl.signal.aborted) return
      if (action === 'save') setError('文件未确认保存。请刷新检查结果，或核对文件格式、大小和可用额度。')
      else setError(action === 'scan' ? '无法读取当前页面，请检查是否需要接管。' : '文件列表读取失败，请重试。')
    } finally {
      if (current.current === ctl) { current.current = undefined; setBusy(undefined) }
    }
  }
  useEffect(() => {
    void load()
    return () => { current.current?.abort(); current.current = undefined }
  }, []) // Drawer remounts on a session or run change.

  const cancel = async () => {
    if (!busy || busy === 'load') return
    const ref = busy
    current.current?.abort()
    current.current = undefined
    setBusy('load')
    try { await post('api/browser/files', { action: 'cancel', sessionId, runId, ref }) }
    catch { setError('未能确认取消，请检查文件列表。') }
    finally { void load() }
  }
  return <Sheet title="浏览器文件" onClose={onClose}>
    {runId && <>
      <div className="fx fx-wrap" style={{ gap: 12, justifyContent: 'space-between' }}>
        <b>当前页面</b>
        <button type="button" disabled={!!busy} onClick={() => void load('scan')}>识别本页文件</button>
      </div>
      <p className="meta">只支持同站直接链接的 PDF、PNG、JPEG、TXT、CSV 和 JSON，每个不超过 5 MiB。点击保存才会下载到本对话。</p>
      {data && !data.choices.length && !busy && <p className="meta">暂无候选文件。翻页或链接失效后，请重新识别。</p>}
      {data?.choices.map(item => <div className="fx fx-wrap" key={item.ref} style={{ gap: 8, paddingBlock: 9, borderTop: '1px solid var(--line)' }}>
        <div style={{ flex: '1 1 12rem', minWidth: 0, overflowWrap: 'anywhere' }}>
          <b>{item.name}</b><div className="meta">{item.origin}</div>
        </div>
        {busy === item.ref
          ? <button type="button" onClick={() => void cancel()}>取消下载</button>
          : <button type="button" disabled={!!busy} onClick={() => void load('save', item.ref)}>保存到对话</button>}
      </div>)}
    </>}
    {error && <p role="alert" className="warn">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="fx fx-wrap" style={{ gap: 12, justifyContent: 'space-between', marginTop: 16 }}>
      <b>本对话已保存</b>
      <button type="button" disabled={!!busy} onClick={() => void load()}>刷新文件</button>
    </div>
    <p className="meta">关闭浏览器后仍可领取，保存 24 小时。每段对话最多 12 个文件、共 20 MiB。仅打开你信任的文件。</p>
    {!data && busy && <p className="meta" role="status">正在读取文件…</p>}
    {data && !data.items.length && <p className="meta">本对话还没有可领取的文件。</p>}
    {data?.items.map(file => <div key={file.id} style={{ paddingBlock: 12, overflowWrap: 'anywhere', borderTop: '1px solid var(--line)' }}>
      <a href={path + '&id=' + encodeURIComponent(file.id)} download rel="noreferrer">下载 {file.name}</a>
      <div className="meta">{file.origin} · {file.size.toLocaleString()} 字节 · {new Date(file.expiresAt).toLocaleString('zh-CN')} 到期</div>
      <details><summary>查看 SHA-256</summary><code>{file.sha256}</code></details>
    </div>)}
  </Sheet>
}
