/**
 * 一键 OAuth SaaS 连接器中心（Connectors Hub）+ 海外高频 IM 双向通道（Telegram / Slack / WhatsApp）：
 * - 展示 8 大办公/研发 SaaS（Gmail、Google 日历、Google 网盘、Outlook、Notion、Linear、Slack、GitHub）
 * - 支持向导式 OAuth 2.0 PKCE 授权与 API Token 直连双模式、一键实时体检与断开撤销
 * - 同步提供 Telegram / Slack / WhatsApp 双向对话渠道配置与连通测试
 */
import { useEffect, useRef, useState } from 'react'
import { post, put } from '../api'
import { usePoll } from '../hooks'
import { Empty, Sheet, confirmAction, copyText, toast, useAction } from '../ui'
import '../styles/boost-features.css'

interface ConnectorItem {
  id: string
  name: string
  category: string
  icon?: string
  description: string
  setupGuide?: string | string[]
  authModes?: Array<'oauth2' | 'api_token'>
  supportsOAuth?: boolean
  supportsApiToken?: boolean
  defaultScopes: string[]
  connection: {
    status: 'disconnected' | 'connected' | 'expired' | 'error'
    authMode?: 'oauth2' | 'api_token' | 'oauth' | 'token' | null
    clientId?: string | null
    accountLabel?: string | null
    scopes: string[]
    lastHealthAt?: string | null
    lastHealthOk?: boolean | null
    lastError?: string | null
    updatedAt?: string | null
  }
}

interface GlobalImItem {
  provider: 'telegram' | 'slack' | 'whatsapp'
  name: string
  enabled: boolean
  configured?: boolean
  hasBotToken?: boolean
  state?: string
  useLongPolling?: boolean
  defaultTargetId?: string
  allowedIds?: string[]
  webhookPath: string
  received: number
  sent: number
  lastError?: string
}

const CATEGORY_ZH: Record<string, string> = {
  mail: '邮件',
  calendar: '日历',
  storage: '云盘',
  docs: '知识文档',
  issue: '项目管理',
  chat: '即时协作',
  code: '代码研发',
  dev: '研发协同',
}

export function ConnectorsHub({ showGlobalIm = true }: { showGlobalIm?: boolean }) {
  const connPoll = usePoll<{ items: ConnectorItem[] }>('api/connectors', 30_000)
  const imPoll = usePoll<{ items: GlobalImItem[] }>('api/im/channels', 30_000)
  const [wizard, setWizard] = useState<ConnectorItem | null>(null)
  const [authTab, setAuthTab] = useState<'oauth' | 'token'>('oauth')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [scopesText, setScopesText] = useState('')
  const [accessToken, setAccessToken] = useState('')
  const [accountLabel, setAccountLabel] = useState('')
  const [oauthUrl, setOauthUrl] = useState('')

  const [editIm, setEditIm] = useState<GlobalImItem | null>(null)
  const [imEnabled, setImEnabled] = useState(true)
  const [imBotToken, setImBotToken] = useState('')
  const [imSigningSecret, setImSigningSecret] = useState('')
  const [imDefaultTarget, setImDefaultTarget] = useState('')
  const [imAllowedIds, setImAllowedIds] = useState('')
  const [imLongPolling, setImLongPolling] = useState(true)

  const { busy, run } = useAction()
  const clientIdRef = useRef<HTMLInputElement | null>(null)
  const accessTokenRef = useRef<HTMLInputElement | null>(null)

  // 监听 OAuth 授权弹窗回传事件自动刷新连接状态
  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return
      if (ev.data && typeof ev.data === 'object' && (ev.data as { type?: string }).type === 'ghosyn-oauth-done') {
        toast('OAuth 授权已完成并自动存入加密密钥库')
        setWizard(null)
        connPoll.reload()
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [connPoll])

  const canOAuth = (c: ConnectorItem) => Boolean(c.supportsOAuth ?? c.authModes?.includes('oauth2'))
  const canApiToken = (c: ConnectorItem) => Boolean(c.supportsApiToken ?? c.authModes?.includes('api_token'))

  const openWizard = (c: ConnectorItem) => {
    setWizard(c)
    setAuthTab(canOAuth(c) ? 'oauth' : 'token')
    setClientId(c.connection.clientId || '')
    setClientSecret('')
    setScopesText((c.defaultScopes || []).join(' '))
    setAccessToken('')
    setAccountLabel(c.connection.accountLabel || '')
    setOauthUrl('')
  }

  const callbackUrl = typeof window !== 'undefined'
    ? `${window.location.origin}/api/connectors/oauth/callback`
    : '/api/connectors/oauth/callback'

  const startOAuth = () => {
    if (busy) return
    if (!wizard || !clientId.trim()) {
      toast('请先填写 OAuth Client ID', true)
      clientIdRef.current?.focus()
      return
    }
    const scopes = scopesText.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean)
    // 在用户点击的同步调用栈内预开窗口，避免异步请求返回后再 window.open 被移动端浏览器拦截
    let popup: Window | null = null
    try { popup = window.open('about:blank', '_blank', 'width=620,height=720') } catch { popup = null }
    void run(async () => {
      try {
        const res = await post<{ authorizeUrl: string }>(`api/connectors/${encodeURIComponent(wizard.id)}/oauth/start`, {
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          redirectUri: callbackUrl,
          ...(scopes.length ? { scopes } : {}),
        })
        setOauthUrl(res.authorizeUrl)
        if (popup && !popup.closed) {
          popup.location.href = res.authorizeUrl
          toast('已打开授权窗口，请完成登录授权')
        } else {
          toast('授权链接已生成，请点击下方「前往授权页」完成授权')
        }
      } catch (err) {
        if (popup && !popup.closed) {
          try { popup.close() } catch { /* ignore */ }
        }
        throw err
      }
    })
  }

  const connectWithToken = () => {
    if (!wizard || !accessToken.trim()) {
      toast('请填写访问令牌 / API Token', true)
      accessTokenRef.current?.focus()
      return
    }
    void run(async () => {
      await post(`api/connectors/${encodeURIComponent(wizard.id)}/connect`, {
        token: accessToken.trim(),
        ...(accountLabel.trim() ? { accountLabel: accountLabel.trim() } : {}),
      })
      setWizard(null)
      connPoll.reload()
    }, `已连接 ${wizard.name}（凭据已加密保存）`)
  }

  const checkHealth = (c: ConnectorItem) => {
    run(async () => {
      const r = await post<{ ok: boolean; latencyMs?: number; accountLabel?: string; message?: string; error?: string }>(`api/connectors/${encodeURIComponent(c.id)}/health`, {})
      toast(r.ok ? `${c.name} 体检正常${r.latencyMs ? ` (${r.latencyMs}ms)` : ''}${r.accountLabel ? ` · ${r.accountLabel}` : ''}` : `${c.name} 体检异常：${r.message || r.error || '连接失败'}`, !r.ok)
      connPoll.reload()
    })
  }

  const disconnect = async (c: ConnectorItem) => {
    if (!(await confirmAction(`确认断开「${c.name}」并清除加密库中的授权令牌吗？`, { title: '断开连接器', danger: true, okLabel: '断开' }))) return
    run(() => post(`api/connectors/${encodeURIComponent(c.id)}/disconnect`, {}), `已断开 ${c.name}`, connPoll.reload)
  }

  const openImModal = (item: GlobalImItem) => {
    setEditIm(item)
    setImEnabled(item.enabled)
    setImBotToken('')
    setImSigningSecret('')
    setImDefaultTarget(item.defaultTargetId || '')
    setImAllowedIds((item.allowedIds || []).join(', '))
    setImLongPolling(item.useLongPolling !== false)
  }

  const saveIm = () => {
    if (!editIm) return
    const allowedIds = imAllowedIds.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean)
    run(async () => {
      await put(`api/im/channels/${encodeURIComponent(editIm.provider)}`, {
        enabled: imEnabled,
        defaultTargetId: imDefaultTarget.trim(),
        allowedIds,
        ...(editIm.provider === 'telegram' ? { useLongPolling: imLongPolling } : {}),
        ...(imBotToken.trim() ? { botToken: imBotToken.trim() } : {}),
        ...(imSigningSecret.trim() ? { signingSecret: imSigningSecret.trim() } : {}),
      })
      setEditIm(null)
      imPoll.reload()
    }, `已更新 ${editIm.name} 配置`)
  }

  const testIm = (item: GlobalImItem) => {
    run(async () => {
      const r = await post<{ ok: boolean; message?: string }>(`api/im/channels/${encodeURIComponent(item.provider)}/test`, {})
      toast(r.message || (r.ok ? `${item.name} 连通正常` : `${item.name} 测试失败`), !r.ok)
      imPoll.reload()
    })
  }

  const connectors = connPoll.d?.items ?? []
  const imChannels = imPoll.d?.items ?? []

  return (
    <section id="connectors-hub" aria-label="SaaS 连接器中心与海外 IM 通道" style={{ marginTop: 18 }}>
      <div className="headrow">
        <div>
          <h2>一键 OAuth SaaS 连接器中心</h2>
          <p className="meta">统一向导式接入 Gmail、Google 日历/网盘、Outlook、Notion、Linear、Slack 与 GitHub；令牌全部 AES-256-GCM 加密存宿主机 Vault，模型无法读取明文。</p>
        </div>
      </div>

      {connPoll.err && connectors.length === 0 ? (
        <p className="warn">加载连接器目录失败：{connPoll.err}</p>
      ) : connectors.length === 0 ? (
        <Empty>正在加载连接器目录…</Empty>
      ) : (
        <div className="boost-grid">
          {connectors.map(c => {
            const connected = c.connection.status === 'connected'
            const expired = c.connection.status === 'expired'
            const hasErr = c.connection.status === 'error'
            return (
              <div key={c.id} className="boost-card">
                <div className="boost-card__head">
                  <div className="boost-card__title">
                    <span className="boost-avatar" aria-hidden="true">{c.icon || '🔌'}</span>
                    <div>
                      <div>{c.name}</div>
                      <span className="meta">{CATEGORY_ZH[c.category] || c.category}</span>
                    </div>
                  </div>
                  <span className="boost-badge" data-tone={connected ? 'ok' : expired ? 'warn' : hasErr ? 'bad' : undefined}>
                    {connected ? '已连接' : expired ? '已过期' : hasErr ? '异常' : '未连接'}
                  </span>
                </div>
                <p className="boost-card__desc">{c.description}</p>
                {c.connection.accountLabel && <div className="meta">已授权账号：<b>{c.connection.accountLabel}</b></div>}
                {c.connection.lastError && <div className="warn" style={{ fontSize: 12 }}>{c.connection.lastError}</div>}
                <div className="boost-card__foot">
                  <button type="button" className={connected ? 'small' : 'primary small'} disabled={busy} onClick={() => openWizard(c)}>
                    {connected || expired ? '重新授权' : '一键接入'}
                  </button>
                  {(connected || expired) && (
                    <>
                      <button type="button" className="ghost small" disabled={busy} onClick={() => checkHealth(c)}>体检</button>
                      <button type="button" className="ghost small danger" disabled={busy} onClick={() => void disconnect(c)}>断开</button>
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {showGlobalIm && (
        <div id="global-im-channels" style={{ marginTop: 22 }}>
          <div className="headrow">
            <div>
              <h2>海外高频 IM 双向通道（Telegram / Slack / WhatsApp）</h2>
              <p className="meta">接入后可在手机端 Telegram、Slack 或 WhatsApp 中直接与 GY 智能体双向对话、接收巡检汇报与确认审批。</p>
            </div>
          </div>
          <div className="boost-grid">
            {imChannels.map(ch => {
              const isConfigured = Boolean(ch.configured ?? ch.hasBotToken)
              return (
                <div key={ch.provider} className="boost-card">
                  <div className="boost-card__head">
                    <b>{ch.name}</b>
                    <span className="boost-badge" data-tone={ch.enabled && isConfigured ? 'ok' : ch.lastError ? 'bad' : undefined}>
                      {ch.enabled && isConfigured ? '已启用' : isConfigured ? '已配置' : '未配置'}
                    </span>
                  </div>
                  <p className="boost-card__desc">
                    Webhook 回调路径：<code className="mono">{ch.webhookPath}</code>
                    {typeof ch.received === 'number' ? ` · 收 ${ch.received} / 发 ${ch.sent}` : ''}
                  </p>
                  {ch.lastError && <div className="warn" style={{ fontSize: 12 }}>{ch.lastError}</div>}
                  <div className="boost-card__foot">
                    <button type="button" className="primary small" disabled={busy} onClick={() => openImModal(ch)}>配置通道</button>
                    <button type="button" className="ghost small" disabled={busy || !isConfigured} onClick={() => testIm(ch)}>连通测试</button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {wizard && (
        <Sheet title={`接入 ${wizard.name}`} onClose={() => setWizard(null)}>
          {Array.isArray(wizard.setupGuide) ? (
            <ol className="conn-guide">
              {wizard.setupGuide.map((step, i) => <li key={i}>{step}</li>)}
            </ol>
          ) : (
            wizard.setupGuide && <p className="meta" style={{ marginTop: 0 }}>{wizard.setupGuide}</p>
          )}
          {canOAuth(wizard) && canApiToken(wizard) && (
            <div className="actions" style={{ marginBottom: 10 }}>
              <button type="button" className={authTab === 'oauth' ? 'primary small' : 'ghost small'} onClick={() => setAuthTab('oauth')}>
                OAuth 2.0 (PKCE) 向导
              </button>
              <button type="button" className={authTab === 'token' ? 'primary small' : 'ghost small'} onClick={() => setAuthTab('token')}>
                API Token / PAT 快速直连
              </button>
            </div>
          )}

          {authTab === 'oauth' && canOAuth(wizard) ? (
            <div>
              <label className="field">
                <span>请先在对应开放平台填写以下回调地址（Callback URL）</span>
                <div className="boost-nlbox">
                  <input className="mono" readOnly value={callbackUrl} />
                  <button type="button" className="small" onClick={() => copyText(callbackUrl, '已复制回调地址')}>复制</button>
                </div>
              </label>
              <label className="field"><span>Client ID</span><input ref={clientIdRef} className="mono" value={clientId} onChange={e => setClientId(e.target.value)} placeholder="应用 Client ID" /></label>
              <label className="field"><span>Client Secret（如服务商要求）</span><input type="password" value={clientSecret} onChange={e => setClientSecret(e.target.value)} placeholder="将加密保存至 Vault" /></label>
              <label className="field"><span>权限范围（Scopes，空格分隔）</span><input className="mono" value={scopesText} onChange={e => setScopesText(e.target.value)} /></label>
              {oauthUrl && (
                <div className="conn-oauth-box">
                  <span className="meta">若授权窗口未自动弹出，请直接点击：</span>
                  <a className="btn primary small" href={oauthUrl} target="_blank" rel="noopener noreferrer">前往授权页 →</a>
                  <button type="button" className="small" onClick={() => copyText(oauthUrl, '已复制授权链接')}>复制授权链接</button>
                </div>
              )}
              <div className="actions">
                <button type="button" onClick={() => setWizard(null)}>取消</button>
                <button type="button" className="primary" disabled={busy} onClick={startOAuth}>发起 OAuth PKCE 授权</button>
              </div>
            </div>
          ) : (
            <div>
              <label className="field"><span>访问令牌（Personal Access Token / Integration Token）</span><input ref={accessTokenRef} type="password" value={accessToken} onChange={e => setAccessToken(e.target.value)} placeholder="粘贴令牌，保存后加密存储" /></label>
              <label className="field"><span>账号显示备注（可选）</span><input value={accountLabel} onChange={e => setAccountLabel(e.target.value)} placeholder="例如：工作账号 / 研发组织" /></label>
              <div className="actions">
                <button type="button" onClick={() => setWizard(null)}>取消</button>
                <button type="button" className="primary" disabled={busy} onClick={connectWithToken}>保存并连接</button>
              </div>
            </div>
          )}
        </Sheet>
      )}

      {editIm && (
        <Sheet title={`配置 ${editIm.name}`} onClose={() => setEditIm(null)}>
          <label className="check" style={{ marginBottom: 10 }}>
            <input type="checkbox" checked={imEnabled} onChange={e => setImEnabled(e.target.checked)} />
            <span><b>启用 {editIm.name} 双向对话通道</b></span>
          </label>
          {editIm.provider === 'telegram' && (
            <label className="check" style={{ marginBottom: 10 }}>
              <input type="checkbox" checked={imLongPolling} onChange={e => setImLongPolling(e.target.checked)} />
              <span><b>使用长轮询模式（无需公网域名与 HTTPS）</b></span>
            </label>
          )}
          <label className="field">
            <span>{editIm.provider === 'whatsapp' ? 'Cloud API Access Token' : 'Bot Token（留空表示不修改已存密文）'}</span>
            <input type="password" value={imBotToken} onChange={e => setImBotToken(e.target.value)} placeholder={(editIm.configured ?? editIm.hasBotToken) ? '••••••（不改请留空）' : '粘贴 Token'} />
          </label>
          <label className="field">
            <span>{editIm.provider === 'telegram' ? 'Webhook Secret Token（可选）' : editIm.provider === 'slack' ? 'Slack Signing Secret' : 'WhatsApp Verify Token / App Secret'}</span>
            <input type="password" value={imSigningSecret} onChange={e => setImSigningSecret(e.target.value)} placeholder="用于验签防伪造回调" />
          </label>
          <label className="field">
            <span>默认推送目标（Chat ID / Channel ID / Phone Number ID）</span>
            <input className="mono" value={imDefaultTarget} onChange={e => setImDefaultTarget(e.target.value)} placeholder="主动巡检汇报时的默认目标" />
          </label>
          <label className="field">
            <span>白名单用户 ID（逗号分隔，留空不限制）</span>
            <input className="mono" value={imAllowedIds} onChange={e => setImAllowedIds(e.target.value)} placeholder="例如：123456789" />
          </label>
          <div className="actions">
            <button type="button" onClick={() => setEditIm(null)}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={saveIm}>{busy ? '保存中…' : '保存通道配置'}</button>
          </div>
        </Sheet>
      )}
    </section>
  )
}
