/**
 * 安全治理中心面板：
 * 1. 自然语言策略规则编译器（编译确定性 allow/deny 规则表，安全红线自动拒编，deny 绝对优先）
 * 2. 已记住的「按范围同类放行」审批授权撤销面板（项目 / 域名 / 命令前缀）
 * 3. 出站「代位凭据（Sentinel）」宿主机代理：向脚本/插件发放 `ghosyn_surr_*` 代位令牌并强制域名绑定替换
 */
import { useState } from 'react'
import { del, post, put } from '../api'
import { usePoll } from '../hooks'
import { Empty, Sheet, confirmAction, toast, useAction } from '../ui'
import '../styles/boost-features.css'

interface CompiledPolicyItem {
  id: string
  name?: string
  sourceText?: string
  naturalText?: string
  effect: 'allow' | 'deny' | 'confirm'
  toolPattern: string
  commandPrefix?: string | null
  domainScope?: string | null
  domainPattern?: string | null
  projectScope?: string | null
  projectId?: string | null
  explanation?: string
  enabled: boolean
  hitCount: number
  createdAt: string
}

interface ApprovalGrantView {
  id: string
  scopeKey: string
  toolName: string
  patternSummary: string
  usedCount: number
  expiresAt: string
}

interface SentinelBindingView {
  id: string
  name: string
  vaultSecretName: string
  surrogateToken: string
  allowedDomains: string[]
  headerName: string
  headerPrefix: string
  useCount: number
  blockedCount: number
}

interface SentinelStatusView {
  running: boolean
  proxyUrl: string | null
  bindingsCount: number
  totalUseCount: number
  totalBlockedCount: number
}

export function SecuritySentinelPanel() {
  const polPoll = usePoll<{ items: CompiledPolicyItem[] }>('api/security/policies', 25_000)
  const grantPoll = usePoll<{ items: ApprovalGrantView[] }>('api/director/approval-grants', 25_000)
  const sentStatusPoll = usePoll<SentinelStatusView>('api/security/sentinel/status', 25_000)
  const sentBindPoll = usePoll<{ items: SentinelBindingView[]; proxyUrl: string | null }>('api/security/sentinel/bindings', 25_000)
  const secretsPoll = usePoll<{ items: Array<{ name: string; description?: string }> }>('api/secrets', 60_000)

  const [nlPolicy, setNlPolicy] = useState('')
  const [previewDraft, setPreviewDraft] = useState<{
    ok: boolean
    effect?: 'allow' | 'deny' | 'confirm'
    toolPattern?: string
    commandPrefix?: string
    domainScope?: string
    domainPattern?: string
    projectScope?: string
    explanation?: string
    rejectedReason?: string
  } | null>(null)

  const [newBindOpen, setNewBindOpen] = useState(false)
  const [bindName, setBindName] = useState('')
  const [bindSecret, setBindSecret] = useState('')
  const [bindDomains, setBindDomains] = useState('')
  const [bindHeader, setBindHeader] = useState('Authorization')
  const [bindPrefix, setBindPrefix] = useState('Bearer ')

  const [testToken, setTestToken] = useState('')
  const [testUrl, setTestUrl] = useState('')
  const [testRes, setTestRes] = useState<{ ok: boolean; message: string } | null>(null)

  const { busy, run } = useAction()

  const compilePreview = () => {
    if (!nlPolicy.trim()) { toast('请输入自然语言策略规则', true); return }
    run(async () => {
      try {
        const res = await post<any>('api/security/policies/compile', { text: nlPolicy.trim() })
        setPreviewDraft(res)
      } catch (e: any) {
        setPreviewDraft({ ok: false, rejectedReason: e?.message || '触发安全红线或无法编译' })
      }
    })
  }

  const savePolicy = () => {
    if (!nlPolicy.trim()) return
    run(async () => {
      await post('api/security/policies', { text: nlPolicy.trim() })
      setNlPolicy('')
      setPreviewDraft(null)
      polPoll.reload()
    }, '策略已编译并加入确定性规则表')
  }

  const togglePolicy = (p: CompiledPolicyItem) => {
    run(() => put(`api/security/policies/${encodeURIComponent(p.id)}`, { enabled: !p.enabled }), p.enabled ? '已暂停规则' : '已启用规则', polPoll.reload)
  }

  const removePolicy = async (p: CompiledPolicyItem) => {
    const label = p.sourceText || p.naturalText || p.name || p.id
    if (!(await confirmAction(`确定撤销策略规则「${label}」吗？`, { title: '撤销策略规则', danger: true, okLabel: '撤销' }))) return
    run(() => del(`api/security/policies/${encodeURIComponent(p.id)}`), '已撤销规则', polPoll.reload)
  }

  const revokeGrant = (g: ApprovalGrantView) => {
    run(() => del(`api/director/approval-grants/${encodeURIComponent(g.id)}`), '已撤销按范围审批放行规则', grantPoll.reload)
  }

  const createBinding = () => {
    const allowedDomains = bindDomains.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean)
    if (!bindName.trim() || !bindSecret.trim() || allowedDomains.length === 0) {
      toast('请填写绑定名称、目标密钥名与至少一个白名单域名', true)
      return
    }
    run(async () => {
      await post('api/security/sentinel/bindings', {
        name: bindName.trim(),
        vaultSecretName: bindSecret.trim(),
        allowedDomains,
        headerName: bindHeader.trim() || 'Authorization',
        headerPrefix: bindPrefix,
      })
      setNewBindOpen(false)
      setBindName('')
      setBindSecret('')
      setBindDomains('')
      sentBindPoll.reload()
      sentStatusPoll.reload()
    }, '已签发代位凭据（Sentinel）绑定')
  }

  const deleteBinding = async (b: SentinelBindingView) => {
    if (!(await confirmAction(`确认撤销代位凭据「${b.name}」吗？相关脚本将立即失效。`, { title: '撤销代位凭据', danger: true, okLabel: '撤销' }))) return
    run(() => del(`api/security/sentinel/bindings/${encodeURIComponent(b.id)}`), '已撤销代位凭据', () => {
      sentBindPoll.reload()
      sentStatusPoll.reload()
    })
  }

  const testSentinel = () => {
    if (!testToken.trim() || !testUrl.trim()) { toast('请选择代位令牌并填写测试目标 URL', true); return }
    run(async () => {
      const r = await post<{ ok: boolean; message: string }>('api/security/sentinel/test', {
        surrogateToken: testToken.trim(),
        targetUrl: testUrl.trim(),
      })
      setTestRes(r)
    })
  }

  const policies = polPoll.d?.items ?? []
  const grants = grantPoll.d?.items ?? []
  const bindings = sentBindPoll.d?.items ?? []
  const status = sentStatusPoll.d

  return (
    <section aria-label="自然语言策略编译与 Sentinel 代位凭据代理" style={{ marginTop: 22 }}>
      <div className="boost-card" style={{ marginBottom: 14 }}>
        <div className="boost-card__head">
          <b>🛡️ 自然语言安全策略编译器（Deny 绝对优先）</b>
          <span className="boost-badge" data-tone="ok">{policies.filter(p => p.enabled).length} 条生效中</span>
        </div>
        <p className="boost-card__desc">
          用自然语言写下权限规则（如「允许执行 git status」「禁止向 evil.example.com 发送请求」），编译器会将其转换为确定性规则表并自动拦截危险红线（如 <code>rm -rf</code> / 放行所有操作）。
        </p>
        <div className="boost-nlbox">
          <input
            aria-label="自然语言安全策略"
            value={nlPolicy}
            onChange={e => setNlPolicy(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') compilePreview() }}
            placeholder="例如：允许在项目中自动执行 npm test / 禁止访问 api.untrusted.com"
          />
          <button type="button" className="small" disabled={busy || !nlPolicy.trim()} onClick={compilePreview}>预览编译</button>
          <button type="button" className="primary small" disabled={busy || !nlPolicy.trim()} onClick={savePolicy}>编译并启用</button>
        </div>

        {previewDraft && (
          <div className="kb-hit" style={{ marginTop: 6, borderLeftColor: previewDraft.ok ? '#0f8a68' : '#dc2626' }}>
            {previewDraft.ok ? (
              <>
                <b>
                  编译结果：
                  {previewDraft.effect === 'deny'
                    ? '🚫 拒绝 (DENY)'
                    : previewDraft.effect === 'confirm'
                      ? '⚠️ 二次确认 (CONFIRM)'
                      : '✅ 放行 (ALLOW)'}
                </b>
                <div className="meta">
                  工具匹配：<code>{previewDraft.toolPattern}</code>
                  {previewDraft.commandPrefix ? ` · 命令前缀：${previewDraft.commandPrefix}` : ''}
                  {(previewDraft.domainScope || previewDraft.domainPattern) ? ` · 域名范围：${previewDraft.domainScope || previewDraft.domainPattern}` : ''}
                  {previewDraft.projectScope ? ` · 项目范围：${previewDraft.projectScope}` : ''}
                  {previewDraft.explanation ? ` · ${previewDraft.explanation}` : ''}
                </div>
              </>
            ) : (
              <span className="warn">红线拦截 / 无法编译：{previewDraft.rejectedReason || previewDraft.explanation}</span>
            )}
          </div>
        )}

        {policies.length > 0 && (
          <div className="list" style={{ marginTop: 10 }}>
            {policies.map(p => {
              const titleText = p.sourceText || p.naturalText || p.name || p.toolPattern
              const domainText = p.domainScope || p.domainPattern
              const projectText = p.projectScope || p.projectId
              return (
                <div key={p.id} className="row row--split">
                  <div>
                    <span
                      className="boost-badge"
                      data-tone={p.effect === 'deny' ? 'bad' : p.effect === 'confirm' ? 'warn' : 'ok'}
                      style={{ marginRight: 6 }}
                    >
                      {p.effect === 'deny' ? 'DENY 禁止' : p.effect === 'confirm' ? 'CONFIRM 确认' : 'ALLOW 放行'}
                    </span>
                    <b>{titleText}</b>
                    <div className="meta">
                      工具 <code>{p.toolPattern}</code>
                      {p.commandPrefix ? ` · 命令 ${p.commandPrefix}` : ''}
                      {domainText ? ` · 域名 ${domainText}` : ''}
                      {projectText ? ` · 项目 ${projectText}` : ''}
                      {' · '}命中 {p.hitCount} 次
                    </div>
                  </div>
                  <div className="actions" style={{ margin: 0 }}>
                    <button type="button" className="ghost small" disabled={busy} onClick={() => togglePolicy(p)}>{p.enabled ? '暂停' : '启用'}</button>
                    <button type="button" className="ghost small danger" disabled={busy} onClick={() => void removePolicy(p)}>撤销</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="boost-card" style={{ marginBottom: 14 }}>
        <div className="boost-card__head">
          <b>✅ 已记住的「按范围同类放行」授权（{grants.length}）</b>
        </div>
        {grants.length === 0 ? (
          <p className="meta" style={{ margin: 0 }}>暂无记住的审批规则。在高危审批卡片上选择「按范围记住同类」后会集中展示于此，可随时一键撤销。</p>
        ) : (
          <div className="list">
            {grants.map(g => (
              <div key={g.id} className="row row--split">
                <div>
                  <b>{g.patternSummary}</b>
                  <div className="meta mono">{g.toolName} · 已放行 {g.usedCount} 次 · 到期 {new Date(g.expiresAt).toLocaleDateString('zh-CN')}</div>
                </div>
                <button type="button" className="ghost small danger" disabled={busy} onClick={() => revokeGrant(g)}>撤销</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="boost-card">
        <div className="boost-card__head">
          <div>
            <b>🔐 出站「代位凭据（Sentinel）」宿主机代理</b>
            <div className="meta">
              {status?.running && status.proxyUrl
                ? <>宿主机回环代理运行中：<code className="mono">{status.proxyUrl}</code> · 已放行 {status.totalUseCount} 次 · 越界拦截 {status.totalBlockedCount} 次</>
                : '将真实 API Key 锁在宿主机内存，仅把 ghosyn_surr_* 代位令牌暴露给沙箱脚本/插件，出站时校验域名白名单后透明替换并脱敏回显。'}
            </div>
          </div>
          <button type="button" className="primary small" onClick={() => setNewBindOpen(true)}>＋ 签发代位凭据</button>
        </div>

        {bindings.length === 0 ? (
          <Empty>尚未签发任何 Sentinel 代位凭据绑定。</Empty>
        ) : (
          <div className="boost-grid">
            {bindings.map(b => (
              <div key={b.id} className="boost-card">
                <div className="boost-card__head">
                  <b>{b.name}</b>
                  <span className="boost-badge" data-tone={b.blockedCount > 0 ? 'warn' : 'ok'}>
                    放行 {b.useCount} / 拦截 {b.blockedCount}
                  </span>
                </div>
                <div className="meta">底层密钥：<code className="mono">{b.vaultSecretName}</code></div>
                <div className="meta">代位令牌：<code className="mono" style={{ wordBreak: 'break-all' }}>{b.surrogateToken}</code></div>
                <div className="meta">绑定域名白名单：<b>{b.allowedDomains.join(', ')}</b></div>
                <div className="boost-card__foot">
                  <button type="button" className="ghost small" onClick={() => { navigator.clipboard?.writeText(b.surrogateToken); toast('已复制代位令牌') }}>复制代位令牌</button>
                  <button type="button" className="ghost small" onClick={() => { setTestToken(b.surrogateToken); setTestUrl(`https://${b.allowedDomains[0]?.replace(/^\*\./, 'api.') || 'example.com'}/v1/test`) }}>测试域名边界</button>
                  <button type="button" className="ghost small danger" disabled={busy} onClick={() => void deleteBinding(b)}>撤销</button>
                </div>
              </div>
            ))}
          </div>
        )}

        {bindings.length > 0 && (
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line, rgba(128,128,128,0.2))' }}>
            <b style={{ fontSize: 13 }}>域名越界拦截模拟验证</b>
            <div className="boost-nlbox" style={{ marginTop: 6 }}>
              <input className="mono" value={testToken} onChange={e => setTestToken(e.target.value)} placeholder="ghosyn_surr_..." aria-label="待测试代位令牌" />
              <input className="mono" value={testUrl} onChange={e => setTestUrl(e.target.value)} placeholder="https://api.github.com/user 或 https://evil.example/steal" aria-label="测试目标地址" />
              <button type="button" className="small primary" disabled={busy} onClick={testSentinel}>模拟校验</button>
            </div>
            {testRes && (
              <p className={testRes.ok ? 'meta' : 'warn'} style={{ margin: '6px 0 0' }}>{testRes.message}</p>
            )}
          </div>
        )}
      </div>

      {newBindOpen && (
        <Sheet title="签发 Sentinel 出站代位凭据" onClose={() => setNewBindOpen(false)}>
          <label className="field"><span>绑定名称</span><input value={bindName} onChange={e => setBindName(e.target.value)} placeholder="例如：GitHub 自动化出站凭据" /></label>
          <label className="field">
            <span>关联密钥库（Vault）名称</span>
            <input
              className="mono"
              list="sentinel-vault-secrets"
              value={bindSecret}
              onChange={e => setBindSecret(e.target.value.toUpperCase())}
              placeholder="例如：GITHUB_TOKEN"
            />
            <datalist id="sentinel-vault-secrets">
              {(secretsPoll.d?.items ?? []).map(s => <option key={s.name} value={s.name}>{s.description || s.name}</option>)}
            </datalist>
          </label>
          <label className="field"><span>允许出站替换的目标域名（逗号分隔，支持 *.example.com）</span><input className="mono" value={bindDomains} onChange={e => setBindDomains(e.target.value)} placeholder="api.github.com, uploads.github.com" /></label>
          <div className="grid2">
            <label className="field"><span>注入请求头</span><input className="mono" value={bindHeader} onChange={e => setBindHeader(e.target.value)} /></label>
            <label className="field"><span>请求头前缀</span><input className="mono" value={bindPrefix} onChange={e => setBindPrefix(e.target.value)} /></label>
          </div>
          <div className="actions">
            <button type="button" onClick={() => setNewBindOpen(false)}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={createBinding}>生成代位凭据</button>
          </div>
        </Sheet>
      )}
    </section>
  )
}
