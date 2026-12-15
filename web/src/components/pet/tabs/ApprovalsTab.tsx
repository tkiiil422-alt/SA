/**
 * 随身工作舱 Tab 1 — 待办与原地审批（ApprovalsTab）：
 * 聚合全平台 5 类需人工介入项，全部支持在当前页面原地一步处置（无需离开现场）：
 * 1. GY 智能体高危操作确认（含倒计时）
 * 2. DAG 任务计划人工审批闸门
 * 3. AI 密钥申请授权（已入库一键授权；未入库时原地内联安全录入后再授权，杜绝静默空值）
 * 4. 自进化技能候选版本 / 高风险插件提案审定
 * 5. 待人工回复的阻塞工单 & 失败工单一键重试
 */
import { useCallback, useEffect, useState } from 'react'
import { del, get, post } from '../../../api'
import { toast } from '../../../ui'
import type { LiveBoardSnapshot } from '../../../../../src/shared/api-types.ts'
import { recordPetBrainEvent } from '../storage'

interface GrantRule {
  id: string
  patternSummary: string
  expiresAt: string
  usedCount: number
}

export interface ApprovalsTabProps {
  board?: LiveBoardSnapshot
  onCloseDeck: () => void
}

function formatRemaining(expiresAt?: string): string {
  if (!expiresAt) return ''
  const ms = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return '即将过期'
  const sec = Math.ceil(ms / 1000)
  if (sec < 60) return `剩余 ${sec}s`
  const min = Math.ceil(sec / 60)
  return `剩余 ${min}m`
}

export function ApprovalsTab({ board, onCloseDeck }: ApprovalsTabProps) {
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({})
  const [doneKeys, setDoneKeys] = useState<Record<string, string>>({})
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [secretExpand, setSecretExpand] = useState<Record<string, boolean>>({})
  const [secretValues, setSecretValues] = useState<Record<string, string>>({})
  const [grants, setGrants] = useState<GrantRule[]>([])

  const refreshGrants = useCallback(async () => {
    try {
      const res = await get<{ items?: GrantRule[] }>('api/director/approval-grants')
      setGrants(res?.items ?? [])
    } catch { /* ignore */ }
  }, [])

  const approvals = board?.approvals
  const directorActions = approvals?.directorActions ?? []
  const missionNodes = approvals?.missionNodes ?? []
  const secretRequests = approvals?.secretRequests ?? []
  const evolutionItems = approvals?.evolutionItems ?? []
  const needsTickets = (board?.open ?? []).filter(t => t.needsPerson)
  const failedTickets = (board?.ended ?? []).filter(t => t.outcome === 'failed').slice(0, 3)

  useEffect(() => {
    void refreshGrants()
  }, [refreshGrants, directorActions.length])

  const runItem = async (key: string, fn: () => Promise<void>, okMsg: string, doneTag: string) => {
    if (busyKeys[key]) return
    setBusyKeys(prev => ({ ...prev, [key]: true }))
    try {
      await fn()
      setDoneKeys(prev => ({ ...prev, [key]: doneTag }))
      recordPetBrainEvent('approval', okMsg, 14)
      toast(okMsg)
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      toast(`操作失败：${msg}`, true)
    } finally {
      setBusyKeys(prev => ({ ...prev, [key]: false }))
    }
  }

  const hasAny = directorActions.length > 0
    || missionNodes.length > 0
    || secretRequests.length > 0
    || evolutionItems.length > 0
    || needsTickets.length > 0
    || failedTickets.length > 0
    || grants.length > 0

  if (!hasAny) {
    return (
      <div className="ghosyn-deck__empty">
        <p className="ghosyn-deck__empty-title">当前没有待你拍板的事项</p>
        <p className="ghosyn-deck__empty-sub">SA 高危确认、DAG 闸门、密钥申请、进化审定与阻塞工单出现时会自动汇集到这里。</p>
        <div className="ghosyn-pet__links">
          <a className="ghosyn-pet__link" href="#/tickets" onClick={onCloseDeck}>任务列表</a>
          <a className="ghosyn-pet__link" href="#/missions" onClick={onCloseDeck}>DAG 计划</a>
          <a className="ghosyn-pet__link" href="#/director" onClick={onCloseDeck}>GY 智能体</a>
        </div>
      </div>
    )
  }

  return (
    <div className="ghosyn-deck__list">
      {/* 1. GY 智能体高危操作确认 */}
      {directorActions.map(act => {
        const key = `act:${act.id}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        const rem = formatRemaining(act.expiresAt)
        const canRemember = act.rememberable === true
        const scopeHint = act.rememberScopeSummary
        const supportsPrefixScope = act.toolName === 'host_exec' || act.toolName === 'ssh_exec'
        const supportsProjectScope = act.toolName === 'dispatch_ticket'
        const supportsDomainScope = act.toolName === 'host_http_probe' || act.toolName === 'connector_call'
        return (
          <div key={key} className="ghosyn-deck__card is-warn">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-warn">高危确认</span>
              <span className="ghosyn-deck__meta mono">{act.toolName}{rem ? ` · ${rem}` : ''}</span>
            </div>
            <p className="ghosyn-deck__cardtext">{act.summary}</p>
            {canRemember && scopeHint && (
              <p className="ghosyn-deck__meta" style={{ margin: '0 0 6px' }}>可记住范围：{scopeHint}</p>
            )}
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : (
              <div className="ghosyn-deck__acts">
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => { await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, { decision: 'approve' }) },
                    '已批准 GY 智能体执行该高危操作',
                    '已批准',
                  )}
                >
                  {busy ? '处理中…' : '批准执行'}
                </button>
                {canRemember && (
                  <>
                    <button
                      type="button"
                      className="ghosyn-deck__btn"
                      disabled={busy}
                      onClick={() => void runItem(
                        key,
                        async () => {
                          await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, { decision: 'approve_always' })
                          await refreshGrants()
                        },
                        '已批准并记住同类授权规则（7天有效）',
                        '已记住',
                      )}
                    >
                      记住同类(7天)
                    </button>
                    {supportsPrefixScope && (
                      <button
                        type="button"
                        className="ghosyn-deck__btn"
                        disabled={busy}
                        onClick={() => void runItem(
                          key,
                          async () => {
                            await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, {
                              decision: 'approve_always',
                              scopeMode: 'prefix',
                            })
                            await refreshGrants()
                          },
                          '已批准并按命令前缀记住放行规则（7天有效）',
                          '已按前缀记住',
                        )}
                      >
                        按命令前缀记住
                      </button>
                    )}
                    {supportsProjectScope && (
                      <button
                        type="button"
                        className="ghosyn-deck__btn"
                        disabled={busy}
                        onClick={() => void runItem(
                          key,
                          async () => {
                            await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, {
                              decision: 'approve_always',
                              scopeMode: 'project',
                            })
                            await refreshGrants()
                          },
                          '已批准并按项目记住放行规则（7天有效）',
                          '已按项目记住',
                        )}
                      >
                        按项目记住
                      </button>
                    )}
                    {supportsDomainScope && (
                      <button
                        type="button"
                        className="ghosyn-deck__btn"
                        disabled={busy}
                        onClick={() => void runItem(
                          key,
                          async () => {
                            await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, {
                              decision: 'approve_always',
                              scopeMode: 'domain',
                            })
                            await refreshGrants()
                          },
                          '已批准并按域名记住放行规则（7天有效）',
                          '已按域名记住',
                        )}
                      >
                        按域名记住
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  className="ghosyn-deck__btn is-danger"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => { await post(`api/director/actions/${encodeURIComponent(act.id)}/decide`, { decision: 'reject' }) },
                    '已拒绝该高危操作',
                    '已拒绝',
                  )}
                >
                  拒绝
                </button>
              </div>
            )}
          </div>
        )
      })}

      {/* 2. DAG 审批闸门 */}
      {missionNodes.map(node => {
        const key = `ms:${node.missionId}:${node.nodeKey}:v${node.planVersion}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        return (
          <div key={key} className="ghosyn-deck__card is-warn">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-warn">DAG 闸门</span>
              <span className="ghosyn-deck__meta ellipsis">{node.missionTitle}</span>
            </div>
            <p className="ghosyn-deck__cardtext">
              <strong>{node.nodeTitle}</strong>
              {node.prompt ? ` — ${node.prompt.slice(0, 80)}` : ''}
            </p>
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : (
              <div className="ghosyn-deck__acts">
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => {
                      await post(
                        `api/missions/${encodeURIComponent(node.missionId)}/nodes/${encodeURIComponent(node.nodeKey)}/approve`,
                        {
                          actorId: 'web:admin',
                          planVersion: node.planVersion,
                          idempotencyKey: `pet:${node.missionId}:${node.nodeKey}:v${node.planVersion}`,
                        },
                      )
                    },
                    `已放行节点「${node.nodeTitle}」`,
                    '已放行',
                  )}
                >
                  {busy ? '放行中…' : '批准放行'}
                </button>
                <a className="ghosyn-deck__btn" href="#/missions" onClick={onCloseDeck}>查看计划</a>
              </div>
            )}
          </div>
        )
      })}

      {/* 3. AI 密钥申请（未入库时必须先安全录入再授权） */}
      {secretRequests.map(req => {
        const key = `sec:${req.id}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        const expanded = Boolean(secretExpand[req.id])
        const val = secretValues[req.id] ?? ''
        return (
          <div key={key} className="ghosyn-deck__card is-warn">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-warn">密钥申请</span>
              <span className="ghosyn-deck__meta mono">{req.name}</span>
              {!req.existsInVault && <span className="ghosyn-deck__tag is-bad">未入库</span>}
            </div>
            <p className="ghosyn-deck__cardtext">
              工单「{req.ticketTitle}」：{req.why || '请求使用该密钥'}
            </p>
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : req.existsInVault ? (
              <div className="ghosyn-deck__acts">
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => { await post(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'grant' }) },
                    `已授权密钥「${req.name}」`,
                    '已授权',
                  )}
                >
                  {busy ? '授权中…' : '批准授权'}
                </button>
                <button
                  type="button"
                  className="ghosyn-deck__btn is-danger"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => { await post(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'deny' }) },
                    `已拒绝密钥「${req.name}」申请`,
                    '已拒绝',
                  )}
                >
                  拒绝
                </button>
              </div>
            ) : (
              <div className="ghosyn-deck__vaultbox">
                {expanded ? (
                  <>
                    <input
                      type="password"
                      className="ghosyn-deck__input"
                      autoComplete="new-password"
                      placeholder={`输入 ${req.name} 的密钥值`}
                      aria-label={`输入密钥 ${req.name}`}
                      value={val}
                      onChange={e => setSecretValues(prev => ({ ...prev, [req.id]: e.target.value }))}
                    />
                    <div className="ghosyn-deck__acts">
                      <button
                        type="button"
                        className="ghosyn-deck__btn is-primary"
                        disabled={busy || !val.trim()}
                        onClick={() => void runItem(
                          key,
                          async () => {
                            await post('api/secrets', {
                              name: req.name,
                              value: val,
                              description: `随身工作舱响应工单「${req.ticketTitle.slice(0, 40)}」录入`,
                            })
                            await post(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'grant' })
                            setSecretValues(prev => ({ ...prev, [req.id]: '' }))
                          },
                          `已录入并授权密钥「${req.name}」`,
                          '已录入并授权',
                        )}
                      >
                        {busy ? '保存中…' : '保存并授权'}
                      </button>
                      <button
                        type="button"
                        className="ghosyn-deck__btn"
                        disabled={busy}
                        onClick={() => setSecretExpand(prev => ({ ...prev, [req.id]: false }))}
                      >
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="ghosyn-deck__acts">
                    <button
                      type="button"
                      className="ghosyn-deck__btn is-primary"
                      disabled={busy}
                      onClick={() => setSecretExpand(prev => ({ ...prev, [req.id]: true }))}
                    >
                      录入并授权
                    </button>
                    <button
                      type="button"
                      className="ghosyn-deck__btn is-danger"
                      disabled={busy}
                      onClick={() => void runItem(
                        key,
                        async () => { await post(`api/secrets/requests/${encodeURIComponent(req.id)}`, { decision: 'deny' }) },
                        `已拒绝密钥「${req.name}」申请`,
                        '已拒绝',
                      )}
                    >
                      拒绝
                    </button>
                    <a className="ghosyn-deck__btn" href="#/secrets" onClick={onCloseDeck}>去密钥库</a>
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}

      {/* 4. 自进化候选技能 / 插件提案审定 */}
      {evolutionItems.map(item => {
        const key = `evo:${item.kind}:${item.id}:${item.version ?? 0}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        const isSkill = item.kind === 'skill_candidate'
        return (
          <div key={key} className="ghosyn-deck__card">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag">{isSkill ? '技能进化' : '插件提案'}</span>
              <span className="ghosyn-deck__meta ellipsis">{item.title}</span>
            </div>
            <p className="ghosyn-deck__cardtext">{item.summary}</p>
            {item.riskTags && item.riskTags.length > 0 && (
              <div className="ghosyn-deck__risks">
                {item.riskTags.map(tag => <span key={tag} className="ghosyn-deck__tag is-bad">{tag}</span>)}
              </div>
            )}
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : (
              <div className="ghosyn-deck__acts">
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => {
                      if (isSkill && item.version) {
                        await post(`api/evolution/skills/${encodeURIComponent(item.id)}/versions/${item.version}/promote`, {})
                      } else {
                        await post(`api/evolution/proposals/${encodeURIComponent(item.id)}/approve`, { actorId: 'web:admin' })
                      }
                    },
                    isSkill ? `已升级技能「${item.title}」` : `已批准插件提案「${item.title}」`,
                    '已批准',
                  )}
                >
                  {busy ? '处理中…' : (isSkill ? '批准升级' : '批准研发')}
                </button>
                <button
                  type="button"
                  className="ghosyn-deck__btn is-danger"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => {
                      if (isSkill && item.version) {
                        await post(`api/evolution/skills/${encodeURIComponent(item.id)}/versions/${item.version}/reject`, {})
                      } else {
                        await post(`api/evolution/proposals/${encodeURIComponent(item.id)}/reject`, {})
                      }
                    },
                    `已拒绝「${item.title}」`,
                    '已拒绝',
                  )}
                >
                  拒绝
                </button>
              </div>
            )}
          </div>
        )
      })}

      {/* 5. 待人工回复工单 */}
      {needsTickets.map(tk => {
        const key = `tk:reply:${tk.id}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        const draft = replyDrafts[tk.id] ?? ''
        return (
          <div key={key} className="ghosyn-deck__card is-warn">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-warn">待回复</span>
              <span className="ghosyn-deck__meta ellipsis">{tk.title}</span>
            </div>
            {tk.question && <p className="ghosyn-deck__cardtext">{tk.question}</p>}
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : (
              <div className="ghosyn-deck__inlineform">
                <input
                  type="text"
                  className="ghosyn-deck__input"
                  placeholder="输入回复指令并继续执行…"
                  aria-label={`回复工单 ${tk.title}`}
                  value={draft}
                  onChange={e => setReplyDrafts(prev => ({ ...prev, [tk.id]: e.target.value }))}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && draft.trim() && !busy) {
                      void runItem(
                        key,
                        async () => {
                          await post(`api/tickets/${encodeURIComponent(tk.id)}/reply`, { text: draft.trim() })
                          setReplyDrafts(prev => ({ ...prev, [tk.id]: '' }))
                        },
                        '回复已送达工位，任务继续执行',
                        '已回复',
                      )
                    }
                  }}
                />
                <div className="ghosyn-deck__acts">
                  <button
                    type="button"
                    className="ghosyn-deck__btn is-primary"
                    disabled={busy || !draft.trim()}
                    onClick={() => void runItem(
                      key,
                      async () => {
                        await post(`api/tickets/${encodeURIComponent(tk.id)}/reply`, { text: draft.trim() })
                        setReplyDrafts(prev => ({ ...prev, [tk.id]: '' }))
                      },
                      '回复已送达工位，任务继续执行',
                      '已回复',
                    )}
                  >
                    {busy ? '发送中…' : '发送回复'}
                  </button>
                  <a
                    className="ghosyn-deck__btn"
                    href={`#/workbench/${encodeURIComponent(tk.id)}`}
                    onClick={onCloseDeck}
                  >
                    进入工作台
                  </a>
                </div>
              </div>
            )}
          </div>
        )
      })}

      {/* 6. 近期失败工单一键重试 */}
      {failedTickets.map(tk => {
        const key = `tk:retry:${tk.id}`
        const busy = Boolean(busyKeys[key])
        const done = doneKeys[key]
        return (
          <div key={key} className="ghosyn-deck__card is-bad">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag is-bad">执行失败</span>
              <span className="ghosyn-deck__meta ellipsis">{tk.title}</span>
            </div>
            {done ? (
              <span className="ghosyn-deck__done">{done}</span>
            ) : (
              <div className="ghosyn-deck__acts">
                <button
                  type="button"
                  className="ghosyn-deck__btn is-primary"
                  disabled={busy}
                  onClick={() => void runItem(
                    key,
                    async () => { await post(`api/tickets/${encodeURIComponent(tk.id)}/retry`, {}) },
                    `已重新派发工单「${tk.title}」`,
                    '已重试',
                  )}
                >
                  {busy ? '重试中…' : '一键重试'}
                </button>
                <a
                  className="ghosyn-deck__btn"
                  href={`#/workbench/${encodeURIComponent(tk.id)}`}
                  onClick={onCloseDeck}
                >
                  查看详情
                </a>
              </div>
            )}
          </div>
        )
      })}

      {/* 7. 已记住的同类自动授权规则 */}
      {grants.map(g => {
        const key = `grant:${g.id}`
        const busy = Boolean(busyKeys[key])
        return (
          <div key={key} className="ghosyn-deck__card">
            <div className="ghosyn-deck__cardhead">
              <span className="ghosyn-deck__tag">记忆授权</span>
              <span className="ghosyn-deck__meta">已放行 {g.usedCount} 次</span>
            </div>
            <p className="ghosyn-deck__cardtext">{g.patternSummary}</p>
            <div className="ghosyn-deck__acts">
              <button
                type="button"
                className="ghosyn-deck__btn is-danger"
                disabled={busy}
                onClick={() => void runItem(
                  key,
                  async () => {
                    await del(`api/director/approval-grants/${encodeURIComponent(g.id)}`)
                    setGrants(prev => prev.filter(x => x.id !== g.id))
                  },
                  '已撤销记住的授权规则',
                  '已撤销',
                )}
              >
                {busy ? '撤销中…' : '撤销'}
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
