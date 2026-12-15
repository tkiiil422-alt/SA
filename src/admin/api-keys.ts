/**
 * 细粒度作用域 API Key 管理（`state/api-keys.json`，0600 权限）。
 *
 * 与全权限 `cli-token` 分离，用于向 CI、外部脚本、Webhook 或只读看板签发受控凭证：
 * - 明文密钥仅在创建时返回一次，落盘仅存 SHA-256 哈希与前缀；
 * - 支持 `read` / `tickets` / `projects` / `director` / `admin` 作用域及过期时间；
 * - 校验使用常量时间比对，并记录 `lastUsedAt` 方便审计与回收。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type ApiKeyScope = 'read' | 'tickets' | 'projects' | 'director' | 'admin'

export const ALL_API_KEY_SCOPES: readonly ApiKeyScope[] = ['read', 'tickets', 'projects', 'director', 'admin']

export interface ApiKeyRecord {
  id: string
  name: string
  prefix: string
  hash: string
  scopes: ApiKeyScope[]
  createdAt: string
  expiresAt?: string
  lastUsedAt?: string
}

export interface ApiKeyPublicView {
  id: string
  name: string
  prefix: string
  scopes: ApiKeyScope[]
  createdAt: string
  expiresAt?: string
  lastUsedAt?: string
  expired: boolean
}

export interface VerifiedApiKey {
  id: string
  name: string
  scopes: ApiKeyScope[]
}

const KEY_PREFIX = 'sak_'
const MAX_KEYS = 100

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function equalHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, file)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

export class ApiKeyStore {
  private readonly file: string
  private readonly now: () => number
  private keys: ApiKeyRecord[] = []
  private lastPersistAt = 0

  constructor(stateDir: string, options: { now?: () => number } = {}) {
    this.file = join(stateDir, 'api-keys.json')
    this.now = options.now ?? (() => Date.now())
    this.load()
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown
      if (!Array.isArray(raw)) return
      this.keys = raw.filter((item): item is ApiKeyRecord => (
        typeof item === 'object'
        && item !== null
        && typeof (item as ApiKeyRecord).id === 'string'
        && typeof (item as ApiKeyRecord).name === 'string'
        && typeof (item as ApiKeyRecord).hash === 'string'
        && Array.isArray((item as ApiKeyRecord).scopes)
      ))
    } catch {
      this.keys = []
    }
  }

  private save(): void {
    writeAtomic(this.file, `${JSON.stringify(this.keys, null, 2)}\n`)
    this.lastPersistAt = this.now()
  }

  list(): ApiKeyPublicView[] {
    const nowMs = this.now()
    return this.keys.map(k => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      scopes: [...k.scopes],
      createdAt: k.createdAt,
      ...(k.expiresAt ? { expiresAt: k.expiresAt } : {}),
      ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
      expired: k.expiresAt ? Date.parse(k.expiresAt) <= nowMs : false,
    }))
  }

  create(input: { name: string; scopes: readonly ApiKeyScope[]; expiresInDays?: number }): { key: string; item: ApiKeyPublicView } {
    if (this.keys.length >= MAX_KEYS) {
      throw new Error(`最多只能创建 ${MAX_KEYS} 个 API Key，请先吊销不再使用的密钥。`)
    }
    const cleanName = input.name.trim().slice(0, 80)
    if (!cleanName) throw new Error('请填写 API Key 名称。')
    const validScopes = [...new Set(input.scopes.filter(s => ALL_API_KEY_SCOPES.includes(s)))]
    if (validScopes.length === 0) throw new Error('请至少选择一个作用域。')

    const secret = `${KEY_PREFIX}${randomBytes(24).toString('base64url')}`
    const id = `key_${randomBytes(6).toString('hex')}`
    const nowMs = this.now()
    const expiresAt = input.expiresInDays && input.expiresInDays > 0
      ? new Date(nowMs + input.expiresInDays * 86_400_000).toISOString()
      : undefined
    const record: ApiKeyRecord = {
      id,
      name: cleanName,
      prefix: `${secret.slice(0, 12)}…`,
      hash: sha256Hex(secret),
      scopes: validScopes,
      createdAt: new Date(nowMs).toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
    }
    this.keys.unshift(record)
    this.save()
    return {
      key: secret,
      item: {
        id: record.id,
        name: record.name,
        prefix: record.prefix,
        scopes: [...record.scopes],
        createdAt: record.createdAt,
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        expired: false,
      },
    }
  }

  revoke(id: string): boolean {
    const before = this.keys.length
    this.keys = this.keys.filter(k => k.id !== id)
    if (this.keys.length === before) return false
    this.save()
    return true
  }

  /** 校验 `Authorization: Bearer sak_...` 头并返回已认证的密钥信息。 */
  verifyHeader(authorizationHeader: string): VerifiedApiKey | undefined {
    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim())
    if (!match) return undefined
    const token = match[1]!
    if (!token.startsWith(KEY_PREFIX)) return undefined
    const digest = sha256Hex(token)
    const nowMs = this.now()
    for (const k of this.keys) {
      if (!equalHex(k.hash, digest)) continue
      if (k.expiresAt && Date.parse(k.expiresAt) <= nowMs) return undefined
      k.lastUsedAt = new Date(nowMs).toISOString()
      // 节流写盘，避免高频调用导致磁盘抖动
      if (nowMs - this.lastPersistAt >= 30_000) {
        try { this.save() } catch { /* ignore */ }
      }
      return { id: k.id, name: k.name, scopes: [...k.scopes] }
    }
    return undefined
  }
}

/** 根据 API Key 作用域校验当前请求路由是否被允许。 */
export function apiKeyAllowsRoute(scopes: readonly ApiKeyScope[], route: string, method: string): boolean {
  if (!route || !route.startsWith('/') || route.includes('..') || route.includes('//') || /%2e/i.test(route) || route.includes('\\')) {
    return false
  }
  if (scopes.includes('admin')) return true
  const m = method.toUpperCase()
  const isRead = m === 'GET' || m === 'HEAD'

  // 敏感管理路由仅允许 admin 作用域
  if (
    route.startsWith('/api-keys')
    || route === '/password'
    || route.startsWith('/system/terminal')
    || route.startsWith('/system/backups/')
    || route.startsWith('/secrets')
  ) {
    return false
  }

  if (route === '/me' || route === '/health' || route === '/overview' || route === '/plugins' || route === '/models' || route === '/models/health' || route === '/search') {
    return isRead
  }
  if (route === '/hub/summary') {
    return isRead && (scopes.includes('read') || scopes.includes('tickets'))
  }
  if (route === '/system/dirs') {
    if (scopes.includes('tickets')) return true
    return isRead && scopes.includes('read')
  }
  if (route === '/plugins/custom') {
    return isRead && scopes.includes('read')
  }

  if (route.startsWith('/tickets') || route.startsWith('/councils') || route.startsWith('/missions') || route.startsWith('/workbench') || route === '/hub/launch') {
    if (scopes.includes('tickets')) return true
    return isRead && scopes.includes('read')
  }
  if (route.startsWith('/projects') || route.startsWith('/uploads')) {
    if (scopes.includes('projects')) return true
    return isRead && scopes.includes('read')
  }
  if (route.startsWith('/director')) {
    if (scopes.includes('director')) return true
    return isRead && scopes.includes('read')
  }
  // Chrome 伴侣扩展协同路由（按最小权限仅放行共享标签组与站点白名单，绝不放行 login/remote/vnc/control）
  if (route === '/browser/extension/tabs' || route === '/browser/extension/commands') {
    if (scopes.includes('director')) return m === 'GET' || m === 'HEAD' || m === 'POST'
    if (route === '/browser/extension/tabs') return isRead && scopes.includes('read')
    return false
  }
  if (route === '/browser/sites') {
    if (scopes.includes('director')) return m === 'GET' || m === 'HEAD' || m === 'POST' || m === 'DELETE'
    return isRead && scopes.includes('read')
  }
  // GY 智能体协同子系统路由：沙箱交付物 / 幕僚长 Bot 团队 / 个人知识库 RAG / 双向语音多模态
  if (
    route === '/artifacts' || route.startsWith('/artifacts/')
    || route === '/team' || route.startsWith('/team/')
    || route === '/knowledge' || route.startsWith('/knowledge/')
    || route === '/multimodal' || route.startsWith('/multimodal/')
  ) {
    if (scopes.includes('director')) return m === 'GET' || m === 'HEAD' || m === 'POST' || m === 'PUT' || m === 'DELETE'
    return isRead && scopes.includes('read')
  }
  if (isRead && scopes.includes('read')) {
    // read 作用域允许读取非敏感统计、事件、记忆、日程、系统状态
    if (
      route.startsWith('/usage')
      || route.startsWith('/events')
      || route.startsWith('/decisions')
      || route.startsWith('/memories')
      || route.startsWith('/skills')
      || route.startsWith('/schedules')
      || route.startsWith('/live/')
      || route === '/system'
      || route === '/runners'
      || route === '/tools/status'
      || route === '/tools/jobs'
      || route === '/pi/status'
      || route.startsWith('/remote/')
    ) {
      return true
    }
  }
  return false
}
