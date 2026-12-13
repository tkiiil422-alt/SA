import { useEffect, useState } from 'react'
import { get, put } from '../api'
import { Sheet, confirmAction } from '../ui'
import { useDisabledPlugins } from './AppShell'

type Draft = { name: string; content: string; revision: number; proof: string }

function exportText(draft: Draft) {
  const url = URL.createObjectURL(new Blob(['# ', draft.name, '\n\n', draft.content, '\n'], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'ghosyn-skill-draft.md'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function TicketSkillDraft({ ticketId }: { ticketId: string }) {
  const [open, setOpen] = useState(false)
  const disabled = useDisabledPlugins()
  if (disabled.has('memory-skills')) return null
  return <>
    <button type="button" className="small" onClick={() => setOpen(true)}>起草复用技能</button>
    {open && <DraftEditor key={ticketId} ticketId={ticketId} close={() => setOpen(false)} />}
  </>
}

function DraftEditor({ ticketId, close }: { ticketId: string; close: () => void }) {
  const path = 'api/tickets/' + encodeURIComponent(ticketId) + '/skill-draft'
  const [saved, setSaved] = useState<Draft>()
  const [edit, setEdit] = useState<Draft>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const dirty = edit?.name !== saved?.name || edit?.content !== saved?.content

  useEffect(() => {
    const ctl = new AbortController()
    get<Draft>(path, ctl.signal).then(draft => {
      if (ctl.signal.aborted) return
      setSaved(draft)
      setEdit(draft)
    }).catch(e => {
      if (!ctl.signal.aborted) setError(e.message || '读取草稿失败，请关闭后重试。')
    })
    return () => ctl.abort()
  }, [path])

  const save = async () => {
    if (!edit || saving) return
    setSaving(true)
    setError('')
    try {
      const next = await put<Draft>(path, edit)
      setSaved(next)
      setEdit(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，未清除你的修改。')
    } finally {
      setSaving(false)
    }
  }
  const dismiss = async () => {
    if (!saving && (!dirty || await confirmAction('关闭会放弃还没保存的修改。', { okLabel: '放弃修改' }))) close()
  }

  return <Sheet title="技能草稿" onClose={dismiss}>
    <p className="meta">根据当前验收类型起草，不复制对话、原始命令和日志。请补上实际操作方法，用参数代替账号和凭据。</p>
    {!edit && !error && <p role="status">正在复核验收结果…</p>}
    {edit && <>
      <label className="field"><span>草稿名称</span>
        <input disabled={saving} maxLength={120} value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} />
      </label>
      <label className="field"><span>复用步骤与验收方法</span>
        <textarea rows={12} disabled={saving} maxLength={10000} value={edit.content}
          onChange={e => setEdit({ ...edit, content: e.target.value })} />
      </label>
      <p className="meta" role="status">{edit.revision && !dirty
        ? '已保存到这张任务。若要复用，请将正文复制到「记忆与自进化 → 技能 SOP 库 → 新建技能」，审核后再启用。'
        : '尚未保存。草稿不会自动启用、触发执行或创建计划。'}</p>
    </>}
    {error && <p className="formerr" role="alert">{error}</p>}
    <div className="actions dialog__actions">
      <button type="button" disabled={saving} onClick={dismiss}>关闭</button>
      {edit && edit.revision > 0 && !dirty && <button type="button" disabled={saving}
        onClick={() => exportText(edit)}>导出 Markdown</button>}
      {edit && <button type="button" className="primary"
        disabled={saving || !edit.name.trim() || !edit.content.trim() || (!!edit.revision && !dirty)}
        onClick={save}>{saving ? '保存中…' : '保存草稿'}</button>}
    </div>
  </Sheet>
}

