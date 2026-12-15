/**
 * 出站「代位凭据（Sentinel）」代理服务：
 * - 为插件、MCP、Worker 脚本发放不透明代位令牌（`ghosyn_surr_<24hex>`），进程内永远拿不到真实 Vault 密钥；
 * - 所有出站请求经宿主机回环 Sentinel 代理转发时，强制校验目标 Hostname 是否命中绑定允许域名白名单：
 *   - 域名匹配：仅在宿主机内存即时替换代位令牌为真实 Vault 密钥，并对上游响应执行回显脱敏；
 *   - 域名不匹配（疑似数据外泄/SSRF/凭据窃取）：立即 403 拦截、计数并写入高危审计事件，绝不泄露真实密钥！
 */
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Vault } from '../admin/vault.ts'
import type { EventLog } from '../ledger/events.ts'

export interface SentinelBindingRecord {
  id: string
  name: string
  vaultSecretName: string
  surrogateToken: string
  allowedDomains: string[]
  headerName: string
  headerPrefix: string
  enabled: boolean
  useCount: number
  blockedCount: number
  lastUsedAt?: string | null
  createdAt: string
}

const SURROGATE_RE = /ghosyn_surr_[a-f0-9]{24}/g
const SURROGATE_TEST_RE = /ghosyn_surr_[a-f0-9]{24}/

/** 检测字符串中是否包含 Sentinel 代位凭据令牌（`ghosyn_surr_<24hex>`）。 */
export function containsSentinelSurrogate(text: string): boolean {
  return Boolean(text) && SURROGATE_TEST_RE.test(text)
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '')
}

export function isDisallowedPrivateHost(hostname: string): boolean {
  const host = normalizeHost(hostname).replace(/^\[|\]$/g, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (host === '::1' || host === '::' || /^fe80:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) || /^::ffff:/i.test(host)) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

export function domainMatchesAllowlist(hostname: string, allowedDomains: readonly string[]): boolean {
  const host = normalizeHost(hostname)
  if (!host) return false
  for (const raw of allowedDomains) {
    const pat = normalizeHost(raw)
    if (!pat || pat === '*') continue
    if (pat === host) return true
    if (pat.startsWith('*.')) {
      const base = pat.slice(2)
      // 拒绝顶级域过宽通配（如 *.com）
      if (!base.includes('.')) continue
      if (host === base || host.endsWith(pat.slice(1))) return true
    }
  }
  return false
}

export class SentinelProxyService {
  private server?: Server
  private listeningUrl = ''
  private readonly doFetch: typeof fetch
  private readonly allowLocalTargetsForTest: boolean

  constructor(private readonly deps: {
    db: DatabaseSync
    vault: Vault
    events?: EventLog
    fetchImpl?: typeof fetch
    allowLocalTargetsForTest?: boolean
  }) {
    this.doFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.allowLocalTargetsForTest = deps.allowLocalTargetsForTest === true
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS sentinel_bindings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        vault_secret_name TEXT NOT NULL,
        surrogate_token TEXT NOT NULL UNIQUE,
        allowed_domains_json TEXT NOT NULL,
        header_name TEXT NOT NULL DEFAULT 'Authorization',
        header_prefix TEXT NOT NULL DEFAULT 'Bearer ',
        enabled INTEGER NOT NULL DEFAULT 1,
        use_count INTEGER NOT NULL DEFAULT 0,
        blocked_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
    `)
    // 兼容旧库平滑补齐自定义头字段
    const cols = new Set(
      (this.deps.db.prepare('PRAGMA table_info(sentinel_bindings)').all() as Array<{ name?: string }>).map(c => String(c.name ?? '')),
    )
    if (!cols.has('header_name')) {
      this.deps.db.exec("ALTER TABLE sentinel_bindings ADD COLUMN header_name TEXT NOT NULL DEFAULT 'Authorization'")
    }
    if (!cols.has('header_prefix')) {
      this.deps.db.exec("ALTER TABLE sentinel_bindings ADD COLUMN header_prefix TEXT NOT NULL DEFAULT 'Bearer '")
    }
  }

  get proxyUrl(): string {
    return this.listeningUrl
  }

  createBinding(input: {
    name: string
    vaultSecretName: string
    allowedDomains: string[]
    headerName?: string
    headerPrefix?: string
  }): SentinelBindingRecord {
    const secretName = input.vaultSecretName.trim()
    if (!this.deps.vault.has(secretName)) {
      throw new Error(`密钥库中不存在密钥 ${secretName}，请先在密钥库中录入。`)
    }
    const domains = [...new Set(input.allowedDomains.map(d => normalizeHost(d)).filter(Boolean))]
    if (domains.length === 0) {
      throw new Error('必须至少绑定一个允许域名（如 api.github.com 或 *.notion.com）')
    }
    for (const d of domains) {
      if (d === '*' || (d.startsWith('*.') && !d.slice(2).includes('.'))) {
        throw new Error(`不允许过宽通配域名「${d}」，请指定具体主机或二级域名通配（如 *.github.com）`)
      }
      const baseHost = d.startsWith('*.') ? d.slice(2) : d
      if (!this.allowLocalTargetsForTest && isDisallowedPrivateHost(baseHost)) {
        throw new Error(`不允许将代位凭据绑定到内网、回环或本地域名「${d}」`)
      }
    }
    const headerName = (input.headerName?.trim() || 'Authorization').replace(/[\r\n:]/g, '').slice(0, 64) || 'Authorization'
    const headerPrefix = (input.headerPrefix ?? 'Bearer ').replace(/[\r\n]/g, '').slice(0, 32)
    const id = `sent_${randomBytes(5).toString('hex')}`
    const surrogateToken = `ghosyn_surr_${randomBytes(12).toString('hex')}`
    const now = new Date().toISOString()
    this.deps.db.prepare(`
      INSERT INTO sentinel_bindings (
        id, name, vault_secret_name, surrogate_token, allowed_domains_json, header_name, header_prefix, enabled, use_count, blocked_count, last_used_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, NULL, ?)
    `).run(id, input.name.trim().slice(0, 80) || secretName, secretName, surrogateToken, JSON.stringify(domains), headerName, headerPrefix, now)
    return this.getBinding(id)!
  }

  getBinding(id: string): SentinelBindingRecord | undefined {
    const row = this.deps.db.prepare('SELECT * FROM sentinel_bindings WHERE id = ?').get(id.trim()) as Record<string, unknown> | undefined
    return row ? this.rowToRecord(row) : undefined
  }

  findBySurrogate(token: string): SentinelBindingRecord | undefined {
    const row = this.deps.db.prepare('SELECT * FROM sentinel_bindings WHERE surrogate_token = ?').get(token) as Record<string, unknown> | undefined
    return row ? this.rowToRecord(row) : undefined
  }

  listBindings(): SentinelBindingRecord[] {
    const rows = this.deps.db.prepare('SELECT * FROM sentinel_bindings ORDER BY created_at DESC LIMIT 100').all() as Record<string, unknown>[]
    return rows.map(r => this.rowToRecord(r))
  }

  deleteBinding(id: string): boolean {
    const info = this.deps.db.prepare('DELETE FROM sentinel_bindings WHERE id = ?').run(id.trim())
    return (info.changes ?? 0) > 0
  }

  /**
   * 执行一次受 Sentinel 域名绑定保护的出站请求：
   * - 扫描 headers / targetUrl / body 中出现的所有 `ghosyn_surr_*` 代位令牌；
   * - 逐一校验目标主机名是否属于每个代位令牌绑定的 `allowedDomains`；
   * - 任一令牌域名越界即立刻拦截阻断，绝不替换为真实密钥！
   */
  async forwardRequest(input: {
    targetUrl: string
    method?: string
    headers?: Record<string, string>
    body?: string
    timeoutMs?: number
  }): Promise<{ ok: boolean; status: number; headers: Record<string, string>; body: string; blocked?: boolean; reason?: string }> {
    let parsed: URL
    try {
      parsed = new URL(input.targetUrl)
    } catch {
      return { ok: false, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_target_url' }), blocked: true, reason: '目标地址格式无效' }
    }
    if (parsed.protocol !== 'https:' && !(this.allowLocalTargetsForTest && parsed.protocol === 'http:')) {
      return { ok: false, status: 403, headers: {}, body: JSON.stringify({ error: 'sentinel_https_required' }), blocked: true, reason: 'Sentinel 仅允许 HTTPS 出站请求' }
    }

    const host = normalizeHost(parsed.hostname)
    if (!this.allowLocalTargetsForTest && isDisallowedPrivateHost(host)) {
      return {
        ok: false,
        status: 403,
        headers: {},
        body: JSON.stringify({ error: 'sentinel_private_target_blocked', message: `Sentinel 禁止访问内网或回环地址：${host}` }),
        blocked: true,
        reason: `禁止访问内网/元数据地址 ${host}`,
      }
    }
    // 生产真实出站前做 DNS 解析校验，阻断指向内网/回环/云元数据 IP 的 DNS 重绑定 SSRF
    if (!this.allowLocalTargetsForTest && !this.deps.fetchImpl) {
      try {
        const resolved = await dnsLookup(host, { all: true })
        if (resolved.some(r => isDisallowedPrivateHost(r.address))) {
          return {
            ok: false,
            status: 403,
            headers: {},
            body: JSON.stringify({ error: 'sentinel_private_dns_blocked', message: `Sentinel 拦截：域名 ${host} 解析指向内网或回环地址` }),
            blocked: true,
            reason: `域名 ${host} DNS 解析指向内网/回环地址`,
          }
        }
      } catch {
        // 解析失败留待实际出站链路报错，避免误杀临时离线环境
      }
    }
    // 禁止代位令牌出现在 URL 主机名或 userinfo 中，防止替换后劫持目标主机
    if (SURROGATE_TEST_RE.test(parsed.host) || SURROGATE_TEST_RE.test(parsed.username) || SURROGATE_TEST_RE.test(parsed.password)) {
      return {
        ok: false,
        status: 403,
        headers: {},
        body: JSON.stringify({ error: 'sentinel_authority_surrogate_forbidden', message: '禁止在 URL 主机名或认证段中嵌入代位凭据令牌' }),
        blocked: true,
        reason: 'URL 权威段禁止嵌入代位凭据令牌',
      }
    }
    const rawHeaders = { ...(input.headers ?? {}) }
    const rawBody = input.body ?? ''
    const combined = `${parsed.href}\n${Object.entries(rawHeaders).map(([k, v]) => `${k}:${v}`).join('\n')}\n${rawBody}`
    const tokens = [...new Set(combined.match(SURROGATE_RE) ?? [])]

    const replacements = new Map<string, string>()
    const matchedBindings: SentinelBindingRecord[] = []
    for (const tok of tokens) {
      const binding = this.findBySurrogate(tok)
      if (!binding || !binding.enabled) {
        return {
          ok: false,
          status: 403,
          headers: {},
          body: JSON.stringify({ error: 'sentinel_unknown_surrogate', message: '无效或已停用的代位凭据令牌' }),
          blocked: true,
          reason: '无效或已停用的代位凭据令牌',
        }
      }
      if (!domainMatchesAllowlist(host, binding.allowedDomains)) {
        this.deps.db.prepare('UPDATE sentinel_bindings SET blocked_count = blocked_count + 1 WHERE id = ?').run(binding.id)
        this.deps.events?.add({
          kind: 'sentinel.blocked',
          level: 'warn',
          text: `Sentinel 拦截代位凭据越权外发：「${binding.name}」禁止发往 ${host}`,
          data: { bindingId: binding.id, targetHost: host, allowedDomains: binding.allowedDomains },
        })
        return {
          ok: false,
          status: 403,
          headers: {},
          body: JSON.stringify({
            error: 'sentinel_domain_violation',
            message: `代位凭据「${binding.name}」仅绑定域名 [${binding.allowedDomains.join(', ')}]，已拦截发往 ${host} 的请求。`,
          }),
          blocked: true,
          reason: `目标域名 ${host} 不在绑定白名单 [${binding.allowedDomains.join(', ')}] 内`,
        }
      }
      let realSecret: string
      try {
        realSecret = this.deps.vault.reveal(binding.vaultSecretName)
      } catch {
        return {
          ok: false,
          status: 503,
          headers: {},
          body: JSON.stringify({ error: 'sentinel_secret_unavailable', message: `代位凭据绑定的密钥「${binding.vaultSecretName}」已不存在或暂不可用` }),
          blocked: true,
          reason: `绑定的密钥 ${binding.vaultSecretName} 不可用`,
        }
      }
      replacements.set(tok, realSecret)
      matchedBindings.push(binding)
    }

    const replaceAll = (text: string): string => {
      let out = text
      for (const [surr, real] of replacements) {
        out = out.split(surr).join(real)
      }
      return out
    }
    const redactBack = (text: string): string => {
      let out = text
      for (const [surr, real] of replacements) {
        if (real.length < 6) continue
        const mask = `[REDACTED:${surr.slice(0, 18)}]`
        const jsonEscaped = JSON.stringify(real).slice(1, -1)
        const variants = new Set<string>([
          real,
          jsonEscaped,
          encodeURIComponent(real),
          Buffer.from(real, 'utf8').toString('base64'),
        ])
        for (const v of variants) {
          if (v.length >= 6) out = out.split(v).join(mask)
        }
      }
      return out
    }

    const finalUrl = replaceAll(parsed.href)
    // 二次校验替换后的 URL 目标主机未被篡改
    let finalParsed: URL
    try {
      finalParsed = new URL(finalUrl)
    } catch {
      return { ok: false, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_final_url' }), blocked: true, reason: '替换后目标地址无效' }
    }
    if (normalizeHost(finalParsed.hostname) !== host) {
      return { ok: false, status: 403, headers: {}, body: JSON.stringify({ error: 'sentinel_host_mismatch' }), blocked: true, reason: '代位替换导致目标主机发生变化，已阻断' }
    }

    const finalHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) {
      const lower = k.toLowerCase()
      if (lower === 'host' || lower === 'x-sentinel-target' || lower === 'content-length' || lower === 'connection' || lower === 'transfer-encoding' || lower === 'proxy-authorization') continue
      finalHeaders[k] = replaceAll(v)
    }
    const method = (input.method ?? 'GET').toUpperCase()
    const finalBody = method === 'GET' || method === 'HEAD' ? undefined : replaceAll(rawBody)

    // 强制 redirect: 'manual'，彻底阻断 301/302/307 重定向把真实密钥或请求体带往非白名单域名
    const clampedTimeout = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? Math.max(500, Math.min(60_000, Math.trunc(input.timeoutMs)))
      : undefined
    const resp = await this.doFetch(finalUrl, {
      method,
      headers: finalHeaders,
      redirect: 'manual',
      ...(finalBody !== undefined ? { body: finalBody } : {}),
      ...(clampedTimeout ? { signal: AbortSignal.timeout(clampedTimeout) } : {}),
    })

    if (resp.status >= 300 && resp.status < 400 && matchedBindings.length > 0) {
      const loc = resp.headers.get('location')
      if (loc) {
        try {
          const redirUrl = new URL(loc, finalUrl)
          const redirHost = normalizeHost(redirUrl.hostname)
          const protoOk = redirUrl.protocol === 'https:' || (this.allowLocalTargetsForTest && redirUrl.protocol === 'http:')
          const hostOk = protoOk
            && (this.allowLocalTargetsForTest || !isDisallowedPrivateHost(redirHost))
            && matchedBindings.every(b => domainMatchesAllowlist(redirHost, b.allowedDomains))
          if (!hostOk) {
            for (const b of matchedBindings) {
              this.deps.db.prepare('UPDATE sentinel_bindings SET blocked_count = blocked_count + 1 WHERE id = ?').run(b.id)
            }
            this.deps.events?.add({
              kind: 'sentinel.redirect_blocked',
              level: 'warn',
              text: `Sentinel 拦截危险重定向：上游试图将携带代位凭据的请求跳转至非白名单主机 ${redirHost}`,
              data: { fromHost: host, redirectHost: redirHost, status: resp.status },
            })
            return {
              ok: false,
              status: 403,
              headers: {},
              body: JSON.stringify({
                error: 'sentinel_redirect_violation',
                message: `上游重定向目标 ${redirHost} 不在代位凭据绑定白名单内，已拦截重定向防止凭据外泄。`,
              }),
              blocked: true,
              reason: `重定向目标 ${redirHost} 不在白名单内`,
            }
          }
        } catch {
          return {
            ok: false,
            status: 403,
            headers: {},
            body: JSON.stringify({ error: 'sentinel_redirect_violation', message: '上游返回非法重定向地址，已安全拦截。' }),
            blocked: true,
            reason: '非法重定向目标',
          }
        }
      }
    }

    const respText = redactBack(await resp.text())
    const respHeaders: Record<string, string> = {}
    resp.headers.forEach((v, k) => {
      respHeaders[k] = redactBack(v)
    })

    const now = new Date().toISOString()
    for (const b of matchedBindings) {
      this.deps.db.prepare('UPDATE sentinel_bindings SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(now, b.id)
    }

    return { ok: resp.ok, status: resp.status, headers: respHeaders, body: respText }
  }

  /** 启动本地回环 Sentinel HTTP 代理监听（127.0.0.1 随机端口）。 */
  async start(): Promise<string> {
    if (this.server) return this.listeningUrl
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttpProxy(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    this.server = server
    this.listeningUrl = `http://127.0.0.1:${port}`
    return this.listeningUrl
  }

  async stop(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = undefined
    this.listeningUrl = ''
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }

  private async handleHttpProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const targetHdr = req.headers['x-sentinel-target']
      const targetUrl = typeof targetHdr === 'string' && targetHdr.trim()
        ? targetHdr.trim()
        : (req.url && /^https?:\/\//i.test(req.url) ? req.url : '')
      if (!targetUrl) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'missing_target', message: '缺少 x-sentinel-target 目标 URL' }))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += b.length
        if (size > 2 * 1024 * 1024) {
          res.writeHead(413).end()
          return
        }
        chunks.push(b)
      }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k] = v
        else if (Array.isArray(v)) headers[k] = v.join(', ')
      }
      const out = await this.forwardRequest({
        targetUrl,
        method: req.method ?? 'GET',
        headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(out.status, { 'content-type': out.headers['content-type'] || 'application/json; charset=utf-8' })
      res.end(out.body)
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'sentinel_upstream_error', message: error instanceof Error ? error.message : String(error) }))
    }
  }

  private rowToRecord(row: Record<string, unknown>): SentinelBindingRecord {
    let allowedDomains: string[] = []
    try { allowedDomains = JSON.parse(String(row.allowed_domains_json ?? '[]')) as string[] } catch { allowedDomains = [] }
    return {
      id: String(row.id),
      name: String(row.name),
      vaultSecretName: String(row.vault_secret_name),
      surrogateToken: String(row.surrogate_token),
      allowedDomains,
      headerName: String(row.header_name ?? 'Authorization'),
      headerPrefix: String(row.header_prefix ?? 'Bearer '),
      enabled: Number(row.enabled) === 1,
      useCount: Number(row.use_count ?? 0),
      blockedCount: Number(row.blocked_count ?? 0),
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      createdAt: String(row.created_at),
    }
  }
}
