/**
 * PWA Web Push 原生推送通知与后台提醒服务（零外部依赖）：
 * - 使用 Node.js 原生 `crypto` 生成并持久化 P-256 VAPID 密钥对（`stateDir/vapid.json`，权限 0600）
 * - 实现 RFC 8292 VAPID ES256 JWT 签发与订阅存储（SQLite `push_subscriptions`）
 * - 支持主动定时任务告警、高危审批待办、工单完工向手机/桌面 PWA 推送原生系统通知
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export interface VapidKeys {
  publicKey: string
  privateKeyPem: string
  subject: string
}

export interface PushSubscriptionRecord {
  id: string
  endpoint: string
  p256dh: string
  auth: string
  userAgent: string
  createdAt: string
  lastSuccessAt?: string | null
  lastError?: string | null
}

export interface PushNotificationPayload {
  title: string
  body: string
  url?: string
  tag?: string
}

function derToRawEcdsaSig(der: Buffer): Buffer {
  // ASN.1 SEQUENCE { INTEGER r, INTEGER s } -> 64 字节 raw (r || s)
  if (der.length < 8 || der[0] !== 0x30) throw new Error('无效 ECDSA DER 签名')
  let pos = 2
  if (der[1]! & 0x80) pos += der[1]! & 0x7f
  if (der[pos] !== 0x02) throw new Error('缺少 r 整数')
  const rLen = der[pos + 1]!
  const rRaw = der.subarray(pos + 2, pos + 2 + rLen)
  pos += 2 + rLen
  if (der[pos] !== 0x02) throw new Error('缺少 s 整数')
  const sLen = der[pos + 1]!
  const sRaw = der.subarray(pos + 2, pos + 2 + sLen)
  const pad32 = (buf: Buffer): Buffer => {
    const trimmed = buf[0] === 0 && buf.length > 32 ? buf.subarray(buf.length - 32) : buf
    if (trimmed.length === 32) return trimmed
    const out = Buffer.alloc(32)
    trimmed.copy(out, 32 - trimmed.length)
    return out
  }
  return Buffer.concat([pad32(rRaw), pad32(sRaw)])
}

export function generateVapidKeys(subject = 'mailto:admin@ghosyn.local'): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  // SPKI DER for P-256 ends with the 65-byte uncompressed EC point (0x04 || X || Y)
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const uncompressedPoint = spki.subarray(spki.length - 65)
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return {
    publicKey: uncompressedPoint.toString('base64url'),
    privateKeyPem,
    subject,
  }
}

/** 签发 RFC 8292 VAPID ES256 Authorization JWT。 */
export function buildVapidAuthHeader(keys: VapidKeys, endpointUrl: string, ttlSec = 3600): string {
  const aud = new URL(endpointUrl).origin
  const exp = Math.floor(Date.now() / 1000) + ttlSec
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url')
  const payloadB64 = Buffer.from(JSON.stringify({ aud, exp, sub: keys.subject })).toString('base64url')
  const signingInput = `${headerB64}.${payloadB64}`
  const signer = createSign('sha256')
  signer.update(signingInput)
  signer.end()
  const derSig = signer.sign(createPrivateKey(keys.privateKeyPem))
  const rawSig = derToRawEcdsaSig(derSig).toString('base64url')
  return `vapid t=${signingInput}.${rawSig}, k=${keys.publicKey}`
}

/**
 * RFC 8291 + RFC 8188 (`aes128gcm`) 标准 Web Push 载荷端到端加密（零外部依赖）。
 * - 接收浏览器订阅的 65 字节 P-256 公钥（base64url）与 16 字节 auth 密钥（base64url）；
 * - 返回带 86 字节 RFC 8188 头（salt[16] || rs[4] || idlen[1] || as_pub[65]）的 AES-128-GCM 密文帧。
 */
export function encryptWebPushPayload(
  plaintext: Buffer | string,
  p256dhBase64Url: string,
  authBase64Url: string,
  opts?: { salt?: Buffer; recordSize?: number },
): Buffer {
  const userPublicKey = Buffer.from(p256dhBase64Url, 'base64url')
  const authSecret = Buffer.from(authBase64Url, 'base64url')
  if (userPublicKey.length !== 65 || userPublicKey[0] !== 0x04) {
    throw new Error('无效的订阅 p256dh P-256 非压缩公钥（需 65 字节且以 0x04 开头）')
  }
  if (authSecret.length !== 16) {
    throw new Error('无效的订阅 auth 密钥（需 16 字节）')
  }

  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const asPublicKey = ecdh.getPublicKey()
  const sharedSecret = ecdh.computeSecret(userPublicKey)

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), userPublicKey, asPublicKey])
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32))

  const salt = opts?.salt ?? randomBytes(16)
  if (salt.length !== 16) throw new Error('Web Push salt 长度必须为 16 字节')

  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12))

  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8')
  const recordSize = Math.max(plainBuf.length + 18, opts?.recordSize ?? 4096)
  const paddedRecord = Buffer.concat([plainBuf, Buffer.from([0x02])])

  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const encrypted = Buffer.concat([cipher.update(paddedRecord), cipher.final(), cipher.getAuthTag()])

  const header = Buffer.alloc(16 + 4 + 1 + asPublicKey.length)
  salt.copy(header, 0)
  header.writeUInt32BE(recordSize, 16)
  header.writeUInt8(asPublicKey.length, 20)
  asPublicKey.copy(header, 21)

  return Buffer.concat([header, encrypted])
}

function hasValidWebPushKeys(sub: Pick<PushSubscriptionRecord, 'p256dh' | 'auth'>): boolean {
  if (!sub.p256dh || !sub.auth) return false
  const pub = Buffer.from(sub.p256dh, 'base64url')
  const auth = Buffer.from(sub.auth, 'base64url')
  return pub.length === 65 && pub[0] === 0x04 && auth.length === 16
}

export class WebPushService {
  readonly keys: VapidKeys
  private readonly doFetch: typeof fetch

  constructor(private readonly deps: {
    db: DatabaseSync
    stateDir: string
    fetchImpl?: typeof fetch
  }) {
    this.doFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    const keyFile = join(deps.stateDir, 'vapid.json')
    if (existsSync(keyFile)) {
      const parsed = JSON.parse(readFileSync(keyFile, 'utf8')) as VapidKeys
      // 校验密钥可加载
      createPrivateKey(parsed.privateKeyPem)
      createPublicKey(createPrivateKey(parsed.privateKeyPem))
      this.keys = parsed
    } else {
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
      this.keys = generateVapidKeys()
      writeFileSync(keyFile, JSON.stringify(this.keys, null, 2), { mode: 0o600 })
    }

    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL DEFAULT '',
        auth TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_success_at TEXT,
        last_error TEXT
      );
    `)
  }

  subscribe(input: { endpoint: string; keys?: { p256dh?: string; auth?: string }; userAgent?: string }): PushSubscriptionRecord {
    const endpoint = input.endpoint.trim()
    const u = new URL(endpoint)
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      throw new Error('推送订阅 endpoint 必须为 HTTPS 地址')
    }
    const existing = this.deps.db.prepare('SELECT id FROM push_subscriptions WHERE endpoint = ?').get(endpoint) as { id?: string } | undefined
    const id = existing?.id || `push_${randomBytes(5).toString('hex')}`
    const now = new Date().toISOString()
    this.deps.db.prepare(`
      INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, user_agent, created_at, last_success_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent,
        last_error = NULL
    `).run(id, endpoint, input.keys?.p256dh?.trim() || '', input.keys?.auth?.trim() || '', (input.userAgent ?? '').slice(0, 160), now)
    return this.list().find(s => s.id === id)!
  }

  unsubscribe(endpointOrId: string): boolean {
    const clean = endpointOrId.trim()
    const info = this.deps.db.prepare('DELETE FROM push_subscriptions WHERE id = ? OR endpoint = ?').run(clean, clean)
    return (info.changes ?? 0) > 0
  }

  list(): PushSubscriptionRecord[] {
    const rows = this.deps.db.prepare('SELECT * FROM push_subscriptions ORDER BY created_at DESC LIMIT 50').all() as Record<string, unknown>[]
    return rows.map(r => ({
      id: String(r.id),
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh ?? ''),
      auth: String(r.auth ?? ''),
      userAgent: String(r.user_agent ?? ''),
      createdAt: String(r.created_at),
      lastSuccessAt: r.last_success_at ? String(r.last_success_at) : null,
      lastError: r.last_error ? String(r.last_error) : null,
    }))
  }

  async broadcast(payload: PushNotificationPayload): Promise<{ sent: number; failed: number; removed: number }> {
    const subs = this.list()
    let sent = 0
    let failed = 0
    let removed = 0
    const bodyText = JSON.stringify({
      title: payload.title.slice(0, 100),
      body: payload.body.slice(0, 240),
      url: payload.url || '/#/director',
      tag: payload.tag || 'ghosyn-alert',
      at: new Date().toISOString(),
    })

    for (const sub of subs) {
      try {
        const authHeader = buildVapidAuthHeader(this.keys, sub.endpoint)
        const headers: Record<string, string> = {
          authorization: authHeader,
          ttl: '3600',
          urgency: 'high',
        }
        let body: Uint8Array | undefined
        if (hasValidWebPushKeys(sub)) {
          const ciphertext = encryptWebPushPayload(bodyText, sub.p256dh, sub.auth)
          headers['content-encoding'] = 'aes128gcm'
          headers['content-type'] = 'application/octet-stream'
          headers['content-length'] = String(ciphertext.byteLength)
          body = new Uint8Array(ciphertext)
        }
        const resp = await this.doFetch(sub.endpoint, {
          method: 'POST',
          headers,
          ...(body !== undefined ? { body } : {}),
        })
        if (resp.status === 404 || resp.status === 410) {
          this.unsubscribe(sub.id)
          removed += 1
          continue
        }
        if (resp.ok || resp.status === 201) {
          sent += 1
          this.deps.db.prepare('UPDATE push_subscriptions SET last_success_at = ?, last_error = NULL WHERE id = ?')
            .run(new Date().toISOString(), sub.id)
        } else {
          failed += 1
          this.deps.db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE id = ?')
            .run(`HTTP ${resp.status}`, sub.id)
        }
      } catch (err) {
        failed += 1
        this.deps.db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE id = ?')
          .run((err instanceof Error ? err.message : String(err)).slice(0, 160), sub.id)
      }
    }
    return { sent, failed, removed }
  }
}
