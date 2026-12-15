/**
 * OAuth SaaS 连接器状态、PKCE 状态机、加密凭据托管（Vault）与体检服务。
 * - 所有 Access Token / Refresh Token / Client Secret / API Token 仅存入 Vault（AES-256-GCM），绝不落明文 SQLite 或回传前端；
 * - 支持 OAuth 2.0 + PKCE（S256）向导、令牌自动刷新、API Token 快速接入、实时连通体检与域名绑定受控代调。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Vault } from '../admin/vault.ts'
import { getConnectorCatalogItem, SAAS_CONNECTOR_CATALOG, type ConnectorCatalogItem } from './catalog.ts'

export type ConnectorStatus = 'disconnected' | 'connected' | 'expired' | 'error'

export interface ConnectorRecord {
  id: string
  authMode: 'oauth2' | 'api_token'
  status: ConnectorStatus
  clientId: string
  scopes: string[]
  accountLabel: string
  expiresAt?: string | null
  lastHealthAt?: string | null
  lastHealthLatencyMs?: number | null
  lastError?: string | null
  connectedAt?: string | null
  updatedAt: string
}

export interface ConnectorPublicView extends ConnectorCatalogItem {
  connection: ConnectorRecord
  supportsOAuth: boolean
  supportsApiToken: boolean
  hasClientSecret: boolean
  hasAccessToken: boolean
  hasRefreshToken: boolean
}

interface PendingOAuthState {
  state: string
  connectorId: string
  codeVerifier: string
  redirectUri: string
  scopes: string[]
  expiresAt: number
}

const OAUTH_STATE_TTL_MS = 10 * 60_000

function secretNameFor(connectorId: string, field: 'CLIENT_SECRET' | 'ACCESS_TOKEN' | 'REFRESH_TOKEN'): string {
  const clean = connectorId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  return `CONN_${clean}_${field}`.slice(0, 64)
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input).digest('base64url')
}

function safeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export class ConnectorService {
  private readonly pendingOAuth = new Map<string, PendingOAuthState>()
  private readonly doFetch: typeof fetch
  private readonly doNow: () => Date

  constructor(private readonly deps: {
    db: DatabaseSync
    vault: Vault
    fetchImpl?: typeof fetch
    now?: () => Date
  }) {
    this.doFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.doNow = deps.now ?? (() => new Date())
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS saas_connectors (
        id TEXT PRIMARY KEY,
        auth_mode TEXT NOT NULL DEFAULT 'oauth2',
        status TEXT NOT NULL DEFAULT 'disconnected',
        client_id TEXT NOT NULL DEFAULT '',
        scopes_json TEXT NOT NULL DEFAULT '[]',
        account_label TEXT NOT NULL DEFAULT '',
        expires_at TEXT,
        last_health_at TEXT,
        last_health_latency_ms INTEGER,
        last_error TEXT,
        connected_at TEXT,
        updated_at TEXT NOT NULL
      );
    `)
  }

  private putSecret(name: string, value: string, description: string): void {
    const clean = value.trim()
    if (!clean) return
    if (this.deps.vault.has(name)) {
      this.deps.vault.update(name, { value: clean, description, origin: 'operator' })
    } else {
      this.deps.vault.create(name, clean, description, 'operator')
    }
  }

  private removeSecret(name: string): void {
    if (this.deps.vault.has(name)) {
      try { this.deps.vault.remove(name) } catch { /* ignore */ }
    }
  }

  private revealSecret(name: string): string | undefined {
    if (!this.deps.vault.has(name)) return undefined
    try { return this.deps.vault.reveal(name) } catch { return undefined }
  }

  private getStored(id: string): ConnectorRecord {
    const row = this.deps.db.prepare('SELECT * FROM saas_connectors WHERE id = ?').get(id) as Record<string, unknown> | undefined
    const catalog = getConnectorCatalogItem(id)
    if (!row) {
      return {
        id,
        authMode: catalog?.authModes[0] ?? 'oauth2',
        status: 'disconnected',
        clientId: '',
        scopes: [...(catalog?.defaultScopes ?? [])],
        accountLabel: '',
        expiresAt: null,
        lastHealthAt: null,
        lastHealthLatencyMs: null,
        lastError: null,
        connectedAt: null,
        updatedAt: '',
      }
    }
    let scopes: string[] = []
    try { scopes = JSON.parse(String(row.scopes_json ?? '[]')) as string[] } catch { scopes = [] }
    let status = String(row.status) as ConnectorStatus
    const expiresAt = row.expires_at ? String(row.expires_at) : null
    if (status === 'connected' && expiresAt && Date.parse(expiresAt) <= this.doNow().getTime()) {
      status = 'expired'
    }
    return {
      id: String(row.id),
      authMode: row.auth_mode === 'api_token' ? 'api_token' : 'oauth2',
      status,
      clientId: String(row.client_id ?? ''),
      scopes,
      accountLabel: String(row.account_label ?? ''),
      expiresAt,
      lastHealthAt: row.last_health_at ? String(row.last_health_at) : null,
      lastHealthLatencyMs: row.last_health_latency_ms !== null && row.last_health_latency_ms !== undefined ? Number(row.last_health_latency_ms) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      connectedAt: row.connected_at ? String(row.connected_at) : null,
      updatedAt: String(row.updated_at ?? ''),
    }
  }

  private upsertRecord(rec: ConnectorRecord): void {
    this.deps.db.prepare(`
      INSERT INTO saas_connectors (
        id, auth_mode, status, client_id, scopes_json, account_label,
        expires_at, last_health_at, last_health_latency_ms, last_error, connected_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        auth_mode = excluded.auth_mode,
        status = excluded.status,
        client_id = excluded.client_id,
        scopes_json = excluded.scopes_json,
        account_label = excluded.account_label,
        expires_at = excluded.expires_at,
        last_health_at = excluded.last_health_at,
        last_health_latency_ms = excluded.last_health_latency_ms,
        last_error = excluded.last_error,
        connected_at = excluded.connected_at,
        updated_at = excluded.updated_at
    `).run(
      rec.id, rec.authMode, rec.status, rec.clientId, JSON.stringify(rec.scopes), rec.accountLabel,
      rec.expiresAt ?? null, rec.lastHealthAt ?? null, rec.lastHealthLatencyMs ?? null,
      rec.lastError ?? null, rec.connectedAt ?? null, rec.updatedAt,
    )
  }

  list(): ConnectorPublicView[] {
    return SAAS_CONNECTOR_CATALOG.map(item => this.view(item.id)!)
  }

  view(id: string): ConnectorPublicView | undefined {
    const item = getConnectorCatalogItem(id)
    if (!item) return undefined
    const connection = this.getStored(id)
    return {
      ...item,
      connection,
      supportsOAuth: item.authModes.includes('oauth2'),
      supportsApiToken: item.authModes.includes('api_token'),
      hasClientSecret: this.deps.vault.has(secretNameFor(id, 'CLIENT_SECRET')),
      hasAccessToken: this.deps.vault.has(secretNameFor(id, 'ACCESS_TOKEN')),
      hasRefreshToken: this.deps.vault.has(secretNameFor(id, 'REFRESH_TOKEN')),
    }
  }

  /** 通过 API Token / Personal Access Token 一键直连（加密写入 Vault）。 */
  connectWithToken(connectorId: string, input: { token: string; accountLabel?: string }): ConnectorPublicView {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知的连接器 ${connectorId}`)
    if (!item.authModes.includes('api_token')) {
      throw new Error(`${item.name} 仅支持 OAuth 2.0 授权接入，请使用一键 OAuth 向导。`)
    }
    const token = input.token.trim()
    if (token.length < 6) throw new Error('凭据 Token 长度过短，请检查后重试。')
    this.putSecret(secretNameFor(connectorId, 'ACCESS_TOKEN'), token, `${item.name} 连接器访问令牌`)
    const nowIso = this.doNow().toISOString()
    const prev = this.getStored(connectorId)
    this.upsertRecord({
      ...prev,
      authMode: 'api_token',
      status: 'connected',
      accountLabel: input.accountLabel?.trim() || prev.accountLabel || `${item.name} Token`,
      expiresAt: null,
      lastError: null,
      connectedAt: nowIso,
      updatedAt: nowIso,
    })
    return this.view(connectorId)!
  }

  /** 启动标准 OAuth 2.0 + PKCE（S256）授权流，返回跳转 URL 与防 CSRF state。 */
  startOAuth(connectorId: string, input: {
    clientId: string
    clientSecret?: string
    redirectUri: string
    scopes?: string[]
  }): { authorizeUrl: string; state: string; redirectUri: string; scopes: string[] } {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知的连接器 ${connectorId}`)
    if (!item.authModes.includes('oauth2')) throw new Error(`${item.name} 不支持 OAuth 2.0`)
    const clientId = input.clientId.trim()
    if (!clientId) throw new Error('请填写 OAuth Client ID')
    const redirectUri = input.redirectUri.trim()
    if (!/^https?:\/\/\S+$/i.test(redirectUri)) throw new Error('Redirect URI 格式无效')

    if (input.clientSecret?.trim()) {
      this.putSecret(secretNameFor(connectorId, 'CLIENT_SECRET'), input.clientSecret, `${item.name} OAuth Client Secret`)
    }
    const scopes = input.scopes && input.scopes.length > 0 ? input.scopes : [...item.defaultScopes]
    const prev = this.getStored(connectorId)
    this.upsertRecord({
      ...prev,
      authMode: 'oauth2',
      clientId,
      scopes,
      updatedAt: this.doNow().toISOString(),
    })

    // 清理过期 pending state
    const nowMs = this.doNow().getTime()
    for (const [k, v] of this.pendingOAuth) {
      if (v.expiresAt <= nowMs) this.pendingOAuth.delete(k)
    }

    const state = randomBytes(24).toString('base64url')
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = sha256Base64Url(codeVerifier)

    this.pendingOAuth.set(state, {
      state,
      connectorId,
      codeVerifier,
      redirectUri,
      scopes,
      expiresAt: nowMs + OAUTH_STATE_TTL_MS,
    })

    const url = new URL(item.authorizeUrl)
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('state', state)
    if (scopes.length > 0) url.searchParams.set('scope', scopes.join(' '))
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (connectorId === 'gmail' || connectorId === 'google-calendar' || connectorId === 'google-drive') {
      url.searchParams.set('access_type', 'offline')
      url.searchParams.set('prompt', 'consent')
    }

    return { authorizeUrl: url.toString(), state, redirectUri, scopes }
  }

  /** 处理 OAuth 回调：校验 state，使用 code + PKCE code_verifier 换取令牌并加密入库。 */
  async completeOAuthCallback(input: { state: string; code: string }): Promise<ConnectorPublicView> {
    const rawState = input.state.trim()
    const code = input.code.trim()
    if (!rawState || !code) throw new Error('缺少 OAuth state 或授权码 code')
    let pending: PendingOAuthState | undefined
    for (const [k, v] of this.pendingOAuth) {
      if (safeEqualStr(k, rawState)) {
        pending = v
        this.pendingOAuth.delete(k)
        break
      }
    }
    if (!pending || pending.expiresAt <= this.doNow().getTime()) {
      throw new Error('OAuth state 无效或已过期，请重新发起授权。')
    }
    const item = getConnectorCatalogItem(pending.connectorId)
    if (!item) throw new Error('连接器已不存在')
    const rec = this.getStored(item.id)
    const clientSecret = this.revealSecret(secretNameFor(item.id, 'CLIENT_SECRET'))

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      client_id: rec.clientId,
      code_verifier: pending.codeVerifier,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    })

    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    }
    if (item.id === 'notion' && clientSecret) {
      headers.authorization = `Basic ${Buffer.from(`${rec.clientId}:${clientSecret}`).toString('base64')}`
    }

    const resp = await this.doFetch(item.tokenUrl, { method: 'POST', headers, body: form.toString() })
    const rawText = await resp.text()
    let data: Record<string, unknown> = {}
    try { data = JSON.parse(rawText) as Record<string, unknown> } catch { data = {} }
    const accessToken = typeof data.access_token === 'string'
      ? data.access_token
      : (typeof (data.authed_user as Record<string, unknown> | undefined)?.access_token === 'string'
          ? String((data.authed_user as Record<string, unknown>).access_token)
          : '')
    if (!resp.ok || !accessToken) {
      const errMsg = typeof data.error_description === 'string' ? data.error_description
        : typeof data.error === 'string' ? data.error : `令牌交换失败 (HTTP ${resp.status})`
      this.upsertRecord({
        ...rec,
        status: 'error',
        lastError: errMsg.slice(0, 200),
        updatedAt: this.doNow().toISOString(),
      })
      throw new Error(errMsg)
    }

    this.putSecret(secretNameFor(item.id, 'ACCESS_TOKEN'), accessToken, `${item.name} OAuth Access Token`)
    if (typeof data.refresh_token === 'string' && data.refresh_token.trim()) {
      this.putSecret(secretNameFor(item.id, 'REFRESH_TOKEN'), data.refresh_token, `${item.name} OAuth Refresh Token`)
    }

    const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : undefined
    const now = this.doNow()
    const expiresAt = expiresIn ? new Date(now.getTime() + expiresIn * 1000).toISOString() : null
    const accountLabel = typeof data.workspace_name === 'string' ? data.workspace_name
      : typeof (data.team as Record<string, unknown> | undefined)?.name === 'string' ? String((data.team as Record<string, unknown>).name)
      : rec.accountLabel || `${item.name} 已授权账号`

    this.upsertRecord({
      ...rec,
      authMode: 'oauth2',
      status: 'connected',
      accountLabel,
      expiresAt,
      lastError: null,
      connectedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    return this.view(item.id)!
  }

  /** 自动刷新临近过期的 OAuth Access Token。 */
  private async ensureFreshToken(connectorId: string): Promise<string> {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知连接器 ${connectorId}`)
    const rec = this.getStored(connectorId)
    const token = this.revealSecret(secretNameFor(connectorId, 'ACCESS_TOKEN'))
    const refreshToken = this.revealSecret(secretNameFor(connectorId, 'REFRESH_TOKEN'))
    const needsRefresh = rec.expiresAt && Date.parse(rec.expiresAt) - this.doNow().getTime() < 5 * 60_000

    if (token && !needsRefresh) return token
    if (!refreshToken || !rec.clientId) {
      if (token) return token
      throw new Error(`${item.name} 尚未连接或令牌已过期，请先在连接器中心授权。`)
    }

    const clientSecret = this.revealSecret(secretNameFor(connectorId, 'CLIENT_SECRET'))
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: rec.clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    })
    const refreshHeaders: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    }
    if (item.id === 'notion' && clientSecret) {
      refreshHeaders.authorization = `Basic ${Buffer.from(`${rec.clientId}:${clientSecret}`).toString('base64')}`
    }
    const resp = await this.doFetch(item.tokenUrl, {
      method: 'POST',
      headers: refreshHeaders,
      redirect: 'manual',
      body: form.toString(),
    })
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>
    if (!resp.ok || typeof data.access_token !== 'string' || !data.access_token) {
      this.upsertRecord({ ...rec, status: 'expired', lastError: '自动续签令牌失败，请重新授权', updatedAt: this.doNow().toISOString() })
      throw new Error(`${item.name} 令牌续签失败，请重新授权。`)
    }
    this.putSecret(secretNameFor(connectorId, 'ACCESS_TOKEN'), data.access_token, `${item.name} OAuth Access Token`)
    if (typeof data.refresh_token === 'string' && data.refresh_token.trim()) {
      this.putSecret(secretNameFor(connectorId, 'REFRESH_TOKEN'), data.refresh_token, `${item.name} OAuth Refresh Token`)
    }
    const now = this.doNow()
    const expiresAt = typeof data.expires_in === 'number' && data.expires_in > 0
      ? new Date(now.getTime() + data.expires_in * 1000).toISOString()
      : null
    this.upsertRecord({ ...rec, status: 'connected', expiresAt, lastError: null, updatedAt: now.toISOString() })
    return data.access_token
  }

  /** 实时连通性体检：校验令牌有效性与延迟，回填账号标识。 */
  async healthCheck(connectorId: string): Promise<{ ok: boolean; latencyMs: number; accountLabel?: string; error?: string; view: ConnectorPublicView }> {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知连接器 ${connectorId}`)
    const t0 = Date.now()
    const rec = this.getStored(connectorId)
    try {
      const token = await this.ensureFreshToken(connectorId)
      const headers: Record<string, string> = {
        accept: 'application/json',
        [item.tokenHeader]: `${item.tokenPrefix}${token}`,
        ...(item.extraHeaders ?? {}),
      }
      const method = item.healthMethod ?? 'GET'
      let body: string | undefined
      if (item.id === 'linear') {
        headers['content-type'] = 'application/json'
        body = JSON.stringify({ query: '{ viewer { id name email } }' })
      }
      const resp = await this.doFetch(item.healthUrl, { method, headers, ...(body ? { body } : {}) })
      const latencyMs = Date.now() - t0
      const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>
      const slackFailed = item.id === 'slack' && payload.ok === false
      if (!resp.ok || slackFailed) {
        const errText = slackFailed
          ? `Slack 认证失败：${String(payload.error ?? 'invalid_auth')}`
          : `HTTP ${resp.status}`
        this.upsertRecord({
          ...rec,
          status: resp.status === 401 ? 'expired' : 'error',
          lastHealthAt: this.doNow().toISOString(),
          lastHealthLatencyMs: latencyMs,
          lastError: errText,
          updatedAt: this.doNow().toISOString(),
        })
        return { ok: false, latencyMs, error: errText, view: this.view(connectorId)! }
      }

      const accountLabel = extractAccountLabel(item.id, payload) || rec.accountLabel || `${item.name} 已连接`
      this.upsertRecord({
        ...rec,
        status: 'connected',
        accountLabel,
        lastHealthAt: this.doNow().toISOString(),
        lastHealthLatencyMs: latencyMs,
        lastError: null,
        updatedAt: this.doNow().toISOString(),
      })
      return { ok: true, latencyMs, accountLabel, view: this.view(connectorId)! }
    } catch (error) {
      const latencyMs = Date.now() - t0
      const msg = error instanceof Error ? error.message : String(error)
      this.upsertRecord({
        ...rec,
        status: 'error',
        lastHealthAt: this.doNow().toISOString(),
        lastHealthLatencyMs: latencyMs,
        lastError: msg.slice(0, 200),
        updatedAt: this.doNow().toISOString(),
      })
      return { ok: false, latencyMs, error: msg, view: this.view(connectorId)! }
    }
  }

  /** 宿主机侧受控代调 SaaS API：强制校验目标域名与路径前缀属于该连接器白名单，禁止跨服务路径穿越或重定向泄密。 */
  async callApi(connectorId: string, input: {
    path: string
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT'
    body?: unknown
    query?: Record<string, string>
  }): Promise<{ ok: boolean; status: number; data: unknown }> {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知连接器 ${connectorId}`)
    const rawPath = input.path.trim()
    if (!rawPath || /^https?:\/\//i.test(rawPath) || rawPath.includes('\\') || rawPath.includes('..')) {
      throw new Error(`非法的连接器接口路径：${rawPath}`)
    }
    const cleanPath = rawPath.replace(/^\/+/, '')
    const baseUrl = new URL(item.apiBaseUrl.replace(/\/+$/, '') + '/')
    const target = new URL(`${item.apiBaseUrl.replace(/\/+$/, '')}/${cleanPath}`)
    if (target.protocol !== 'https:' || !item.allowedDomains.includes(target.hostname)) {
      throw new Error(`目标域名 ${target.hostname} 不在 ${item.name} 允许访问的白名单内`)
    }
    if (!target.pathname.startsWith(baseUrl.pathname.replace(/\/+$/, ''))) {
      throw new Error(`目标路径 ${target.pathname} 越出 ${item.name} 允许的 API 前缀范围`)
    }
    for (const [k, v] of Object.entries(input.query ?? {})) {
      target.searchParams.set(k, v)
    }
    const token = await this.ensureFreshToken(connectorId)
    const headers: Record<string, string> = {
      accept: 'application/json',
      [item.tokenHeader]: `${item.tokenPrefix}${token}`,
      ...(item.extraHeaders ?? {}),
    }
    const method = input.method ?? 'GET'
    let bodyStr: string | undefined
    if (input.body !== undefined && method !== 'GET') {
      headers['content-type'] = 'application/json'
      bodyStr = typeof input.body === 'string' ? input.body : JSON.stringify(input.body)
    }
    const resp = await this.doFetch(target.toString(), {
      method,
      headers,
      redirect: 'manual',
      ...(bodyStr ? { body: bodyStr } : {}),
    })
    let raw = await resp.text()
    if (token.length >= 6) {
      raw = raw.split(token).join('[REDACTED_TOKEN]')
    }
    let data: unknown = raw
    try { data = raw ? JSON.parse(raw) : {} } catch { data = raw.slice(0, 8000) }
    return { ok: resp.ok, status: resp.status, data }
  }

  disconnect(connectorId: string): ConnectorPublicView {
    const item = getConnectorCatalogItem(connectorId)
    if (!item) throw new Error(`未知连接器 ${connectorId}`)
    this.removeSecret(secretNameFor(connectorId, 'ACCESS_TOKEN'))
    this.removeSecret(secretNameFor(connectorId, 'REFRESH_TOKEN'))
    this.removeSecret(secretNameFor(connectorId, 'CLIENT_SECRET'))
    const nowIso = this.doNow().toISOString()
    this.upsertRecord({
      id: connectorId,
      authMode: item.authModes[0] ?? 'oauth2',
      status: 'disconnected',
      clientId: '',
      scopes: [...item.defaultScopes],
      accountLabel: '',
      expiresAt: null,
      lastHealthAt: null,
      lastHealthLatencyMs: null,
      lastError: null,
      connectedAt: null,
      updatedAt: nowIso,
    })
    return this.view(connectorId)!
  }
}

function extractAccountLabel(connectorId: string, payload: Record<string, unknown>): string {
  if (connectorId === 'gmail' && typeof payload.emailAddress === 'string') return payload.emailAddress
  if (connectorId === 'google-drive') {
    const u = payload.user as Record<string, unknown> | undefined
    if (typeof u?.emailAddress === 'string') return u.emailAddress
    if (typeof u?.displayName === 'string') return u.displayName
  }
  if (connectorId === 'outlook') {
    if (typeof payload.mail === 'string' && payload.mail) return payload.mail
    if (typeof payload.userPrincipalName === 'string') return payload.userPrincipalName
  }
  if (connectorId === 'notion' && typeof payload.name === 'string') return payload.name
  if (connectorId === 'linear') {
    const viewer = (payload.data as Record<string, unknown> | undefined)?.viewer as Record<string, unknown> | undefined
    if (typeof viewer?.email === 'string') return viewer.email
    if (typeof viewer?.name === 'string') return viewer.name
  }
  if (connectorId === 'slack') {
    const team = typeof payload.team === 'string' ? payload.team : ''
    const user = typeof payload.user === 'string' ? payload.user : ''
    return [team, user].filter(Boolean).join(' / ')
  }
  if (connectorId === 'github' && typeof payload.login === 'string') return `@${payload.login}`
  return ''
}
