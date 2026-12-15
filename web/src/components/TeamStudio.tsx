/**
 * 「幕僚长（Chief of Staff）」多角色常驻 Bot 团队 + 开箱主动 Routine 模板 + 自然语言 Routine 编译器：
 * - 展示并管理多个拥有独立人设、独立持久化记忆与独立权限边界的常驻角色 Bot
 * - 在对话中支持 `@角色` 接力协作，并支持查看/补充单个角色的专属记忆
 * - 内置每日晨报、日终复盘、竞品/舆情巡检等开箱即用的主动 Routine 模板与一句话自然语言编译启用
 */
import { useState } from 'react'
import { del, get, post, put } from '../api'
import { usePoll } from '../hooks'
import { Empty, Sheet, confirmAction, toast, useAction } from '../ui'
import '../styles/boost-features.css'

export interface PersistentBotView {
  id: string
  handle: string
  name: string
  avatar: string
  roleTitle: string
  persona: string
  memoryNamespace: string
  allowedTools: string[]
  autonomyLevel: 'read_only' | 'confirm_write' | 'autonomous'
  enabled: boolean
  builtin: boolean
  memoryCount?: number
}

interface RoutineTemplateView {
  id: string
  name: string
  description: string
  botHandle: string
  triggerKind: 'cron' | 'interval'
  cronExpr?: string
  intervalSec?: number
  actionKind: 'director_prompt' | 'browser_routine'
  allowBrowser?: boolean
}

interface CompiledRoutinePreview {
  name: string
  description: string
  triggerKind: 'cron' | 'interval' | 'once'
  cronExpr?: string | null
  intervalSec?: number | null
  actionKind: 'director_prompt' | 'browser_routine'
  botHandle?: string
  allowBrowser?: boolean
  targetUrl?: string
  actionConfig?: Record<string, unknown>
  humanSchedule: string
}

const AUTONOMY_LABEL: Record<PersistentBotView['autonomyLevel'], string> = {
  read_only: '只读分析',
  confirm_write: '写操作需确认',
  autonomous: '高度自治',
}

export function TeamStudio({ onScheduleCreated }: { onScheduleCreated?: () => void }) {
  const botsPoll = usePoll<{ items: PersistentBotView[] }>('api/team/bots', 25_000)
  const tplPoll = usePoll<{ items: RoutineTemplateView[] }>('api/team/templates', 60_000)
  const [nlText, setNlText] = useState('')
  const [compiled, setCompiled] = useState<CompiledRoutinePreview | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [memSheet, setMemSheet] = useState<{ bot: PersistentBotView; items: Array<{ id: string; title: string; content: string }> } | null>(null)
  const [newMemTitle, setNewMemTitle] = useState('')
  const [newMemContent, setNewMemContent] = useState('')

  // 新建角色表单
  const [handle, setHandle] = useState('')
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState('🧠')
  const [roleTitle, setRoleTitle] = useState('')
  const [persona, setPersona] = useState('')
  const [autonomy, setAutonomy] = useState<PersistentBotView['autonomyLevel']>('confirm_write')

  const { busy, run } = useAction()

  const compileNl = () => {
    if (!nlText.trim()) { toast('请输入一句自然语言 Routine 描述', true); return }
    run(async () => {
      const res = await post<{ compiled: CompiledRoutinePreview }>('api/team/nl-routine/compile', { text: nlText.trim() })
      setCompiled(res.compiled)
    })
  }

  const activateNl = () => {
    if (!nlText.trim()) return
    run(async () => {
      await post('api/team/nl-routine/activate', { text: nlText.trim(), channel: 'web' })
      setNlText('')
      setCompiled(null)
      onScheduleCreated?.()
    }, '自然语言 Routine 已编译并自动加入定时调度')
  }

  const activateTemplate = (tpl: RoutineTemplateView) => {
    run(async () => {
      await post(`api/team/templates/${encodeURIComponent(tpl.id)}/activate`, { channel: 'web' })
      onScheduleCreated?.()
    }, `已一键启用「${tpl.name}」主动 Routine`)
  }

  const openBotMemories = (bot: PersistentBotView) => {
    run(async () => {
      const res = await get<{ bot: PersistentBotView; items: Array<{ id: string; title: string; content: string }> }>(`api/team/bots/${encodeURIComponent(bot.id)}/memories`)
      setMemSheet({ bot: res.bot || bot, items: res.items || [] })
    })
  }

  const addBotMemory = () => {
    if (!memSheet || !newMemTitle.trim() || !newMemContent.trim()) { toast('请填写标题和记忆内容', true); return }
    run(async () => {
      await post(`api/team/bots/${encodeURIComponent(memSheet.bot.id)}/memories`, {
        title: newMemTitle.trim(),
        content: newMemContent.trim(),
      })
      setNewMemTitle('')
      setNewMemContent('')
      const refreshed = await get<{ bot: PersistentBotView; items: Array<{ id: string; title: string; content: string }> }>(`api/team/bots/${encodeURIComponent(memSheet.bot.id)}/memories`)
      setMemSheet({ bot: refreshed.bot || memSheet.bot, items: refreshed.items || [] })
      botsPoll.reload()
    }, `已写入 @${memSheet.bot.handle} 专属记忆`)
  }

  const createBot = () => {
    if (!handle.trim() || !name.trim() || !persona.trim()) { toast('请填写代号、名称与人设提示词', true); return }
    run(async () => {
      await post('api/team/bots', {
        handle: handle.trim(),
        name: name.trim(),
        avatar: avatar.trim() || '🤖',
        roleTitle: roleTitle.trim() || '专职常驻智能体',
        persona: persona.trim(),
        autonomyLevel: autonomy,
      })
      setCreateOpen(false)
      setHandle('')
      setName('')
      setRoleTitle('')
      setPersona('')
      botsPoll.reload()
    }, '已创建常驻角色 Bot')
  }

  const toggleBot = (bot: PersistentBotView) => {
    run(() => put(`api/team/bots/${encodeURIComponent(bot.id)}`, { enabled: !bot.enabled }), bot.enabled ? '已停用角色' : '已启用角色', botsPoll.reload)
  }

  const removeBot = async (bot: PersistentBotView) => {
    if (!(await confirmAction(`确认删除自定义角色「${bot.name}」(@${bot.handle})？`, { title: '删除角色', danger: true, okLabel: '删除' }))) return
    run(() => del(`api/team/bots/${encodeURIComponent(bot.id)}`), '已删除角色', botsPoll.reload)
  }

  const bots = botsPoll.d?.items ?? []
  const templates = tplPoll.d?.items ?? []

  return (
    <section aria-label="幕僚长常驻 Bot 团队与自然语言 Routine" style={{ marginTop: 18 }}>
      <div className="boost-card" style={{ marginBottom: 14 }}>
        <div className="boost-card__head">
          <b>✨ 自然语言一句话创建主动 Routine</b>
          <span className="boost-badge" data-tone="ok">自动编译 Cron + 角色路由</span>
        </div>
        <p className="boost-card__desc">
          示例：「每个工作日早上 8 点半让 @幕僚长 汇总昨日工单进展和待办发晨报」或「每 2 小时用浏览器打开 https://status.example.com 检查服务健康」。
        </p>
        <div className="boost-nlbox">
          <input
            aria-label="自然语言 Routine 描述"
            value={nlText}
            onChange={e => setNlText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') compileNl() }}
            placeholder="用一句话描述你想定时自动化的巡检或汇报任务…"
          />
          <button type="button" className="small" disabled={busy || !nlText.trim()} onClick={compileNl}>预览编译</button>
          <button type="button" className="primary small" disabled={busy || !nlText.trim()} onClick={activateNl}>一键启用</button>
        </div>
        {compiled && (
          <div className="kb-hit" style={{ marginTop: 6 }}>
            <b>{compiled.name}</b> · <span className="meta">{compiled.humanSchedule}</span>
            <div className="meta" style={{ marginTop: 4 }}>
              执行类型：{compiled.actionKind === 'browser_routine' ? '定时浏览器巡检' : '角色智能巡检'}
              {compiled.botHandle ? ` · 负责角色：@${compiled.botHandle}` : ''}
              {compiled.cronExpr ? ` · Cron: ${compiled.cronExpr}` : ''}
              {(compiled.targetUrl || (typeof compiled.actionConfig?.url === 'string' ? compiled.actionConfig.url : ''))
                ? ` · 目标网址: ${compiled.targetUrl || String(compiled.actionConfig?.url)}`
                : ''}
            </div>
          </div>
        )}
      </div>

      <div className="headrow">
        <div>
          <h2>常驻多角色 Bot 团队（独立记忆 · @ 接力协作）</h2>
          <p className="meta">每位常驻角色都拥有独立人设、独立记忆命名空间和权限边界；在 GY 智能体对话中直接 <code>@幕僚长</code> / <code>@深度研究员</code> 即可接力分工。</p>
        </div>
        <button type="button" className="primary small" onClick={() => setCreateOpen(true)}>＋ 新建常驻角色</button>
      </div>

      {bots.length === 0 ? (
        <Empty>正在加载常驻 Bot 团队…</Empty>
      ) : (
        <div className="boost-grid">
          {bots.map(bot => (
            <div key={bot.id} className="boost-card">
              <div className="boost-card__head">
                <div className="boost-card__title">
                  <span className="boost-avatar" aria-hidden="true">{bot.avatar}</span>
                  <div>
                    <div>{bot.name} <span className="meta mono">@{bot.handle}</span></div>
                    <div className="meta">{bot.roleTitle}</div>
                  </div>
                </div>
                <span className="boost-badge" data-tone={bot.enabled ? 'ok' : undefined}>
                  {bot.enabled ? AUTONOMY_LABEL[bot.autonomyLevel] : '已停用'}
                </span>
              </div>
              <p className="boost-card__desc">{bot.persona.slice(0, 120)}{bot.persona.length > 120 ? '…' : ''}</p>
              <div className="meta">独立记忆空间：<code className="mono">{bot.memoryNamespace}</code>（{bot.memoryCount ?? 0} 条）</div>
              <div className="boost-card__foot">
                <button type="button" className="small" disabled={busy} onClick={() => openBotMemories(bot)}>专属记忆</button>
                <button type="button" className="ghost small" disabled={busy} onClick={() => toggleBot(bot)}>{bot.enabled ? '停用' : '启用'}</button>
                {!bot.builtin && (
                  <button type="button" className="ghost small danger" disabled={busy} onClick={() => void removeBot(bot)}>删除</button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {templates.length > 0 && (
        <div style={{ marginTop: 18 }}>
          <h3>幕僚长开箱主动 Routine 模板</h3>
          <div className="boost-grid">
            {templates.map(tpl => (
              <div key={tpl.id} className="boost-card">
                <div className="boost-card__head">
                  <b>{tpl.name}</b>
                  <span className="boost-badge">@{tpl.botHandle}</span>
                </div>
                <p className="boost-card__desc">{tpl.description}</p>
                <div className="meta mono">
                  {tpl.triggerKind === 'cron' ? `Cron: ${tpl.cronExpr}` : `每 ${tpl.intervalSec} 秒`}
                  {tpl.allowBrowser ? ' · 允许定时浏览器' : ''}
                </div>
                <div className="boost-card__foot">
                  <button type="button" className="primary small" disabled={busy} onClick={() => activateTemplate(tpl)}>一键开启</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {createOpen && (
        <Sheet title="新建常驻角色 Bot" onClose={() => setCreateOpen(false)}>
          <div className="grid2">
            <label className="field"><span>英文代号 handle（用于 @ 点名）</span><input className="mono" value={handle} onChange={e => setHandle(e.target.value)} placeholder="如 finance 或 quant" /></label>
            <label className="field"><span>显示名称</span><input value={name} onChange={e => setName(e.target.value)} placeholder="例如：财务分析官" /></label>
          </div>
          <div className="grid2">
            <label className="field"><span>头衔定位</span><input value={roleTitle} onChange={e => setRoleTitle(e.target.value)} placeholder="例如：月度对账与预算把关" /></label>
            <label className="field"><span>权限级别</span>
              <select value={autonomy} onChange={e => setAutonomy(e.target.value as PersistentBotView['autonomyLevel'])}>
                <option value="read_only">只读分析（最安全）</option>
                <option value="confirm_write">写操作需人工确认（推荐）</option>
                <option value="autonomous">高度自治</option>
              </select>
            </label>
          </div>
          <label className="field"><span>图标 Emoji</span><input value={avatar} onChange={e => setAvatar(e.target.value)} style={{ maxWidth: 80 }} /></label>
          <label className="field"><span>角色人设与职责规范</span><textarea rows={4} value={persona} onChange={e => setPersona(e.target.value)} placeholder="写清楚这个角色的专长、汇报风格、关注指标与工作红线…" /></label>
          <div className="actions">
            <button type="button" onClick={() => setCreateOpen(false)}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={createBot}>创建角色</button>
          </div>
        </Sheet>
      )}

      {memSheet && (
        <Sheet title={`@${memSheet.bot.handle}（${memSheet.bot.name}）独立持久化记忆`} onClose={() => setMemSheet(null)}>
          <p className="meta">此记忆空间仅归属于 <code>{memSheet.bot.memoryNamespace}</code>，不会污染其他角色的上下文。</p>
          <div className="boost-card" style={{ marginBottom: 12 }}>
            <b>为该角色补充一条长期记忆</b>
            <input value={newMemTitle} onChange={e => setNewMemTitle(e.target.value)} placeholder="标题，例如：周报指标口径" />
            <textarea rows={3} value={newMemContent} onChange={e => setNewMemContent(e.target.value)} placeholder="正文内容…" />
            <div className="actions">
              <button type="button" className="primary small" disabled={busy} onClick={addBotMemory}>写入角色记忆</button>
            </div>
          </div>
          {memSheet.items.length === 0 ? (
            <Empty>该角色尚无独立记忆。</Empty>
          ) : (
            <div className="list">
              {memSheet.items.map(m => (
                <div key={m.id} className="row">
                  <b>{m.title}</b>
                  <span className="meta">{m.content}</span>
                </div>
              ))}
            </div>
          )}
        </Sheet>
      )}
    </section>
  )
}
