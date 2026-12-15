import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const invalid = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const card = (s: string) => /^\d{13,19}$/.test(s.replace(/[ -]/g, ''))
export const loginPair = z.object({
  username: z.string().trim().min(1).max(254).refine(s => !invalid.test(s) && !card(s)),
  password: z.string().min(1).max(512).refine(s => !!s.trim() && !invalid.test(s) && !card(s)
    && !/^\d{3,8}$/.test(s.replace(/[ -]/g, ''))),
}).strict()
export type LoginPair = z.infer<typeof loginPair>

function check(path: string, folder = false) {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return false
  if (st.isSymbolicLink() || (folder ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || st.size > 8192)
    || (process.platform !== 'win32' && ((st.mode & 0o077) || st.uid !== process.getuid?.()))) throw new Error()
  return true
}

// Windows ACL mode bits do not provide Unix 0600 semantics. Only the random envelope key
// passes through this fixed, noninteractive DPAPI bridge. No credential, user text or file path.
function windowsKey(data: Buffer, protect: boolean): Buffer {
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:\\[^\\]+$/.test(root)) throw new Error()
  const binary = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
    '$v=[Convert]::FromBase64String([Console]::In.ReadToEnd());' +
    '$k=[Security.Cryptography.ProtectedData]::' + (protect ? 'Protect' : 'Unprotect') +
    '($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($k))'
  const result = spawnSync(binary, ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, shell: false, timeout: 5000, maxBuffer: 16384, input: data.toString('base64'),
    env: { SystemRoot: root, WINDIR: root, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA, TEMP: process.env.TEMP, TMP: process.env.TMP },
  })
  if (result.status !== 0 || !result.stdout?.length) throw new Error()
  const value = Buffer.from(result.stdout.toString('ascii'), 'base64')
  result.stdout.fill(0)
  if (protect ? value.length < 64 || value.length > 8192 : value.length !== 32) throw new Error()
  return value
}

/** Separate from admin Vault, backups, ticket grants and events. No secret listing or reveal API. */
export class LoginStore {
  readonly #folder: string
  #key?: Buffer
  constructor(stateDir: string) { this.#folder = stateDir ? join(stateDir, 'browser-logins-v1') : '' }

  #initialize() {
    if (!this.#folder) throw new Error()
    if (!check(this.#folder, true)) mkdirSync(this.#folder, { mode: 0o700 })
    if (!check(this.#folder, true)) throw new Error()
    const keyFile = join(this.#folder, 'vault.key')
    if (!check(keyFile)) {
      if (this.#key || readdirSync(this.#folder).length) throw new Error()
      const generated = randomBytes(32)
      try {
        const data = process.platform === 'win32' ? windowsKey(generated, true) : generated
        writeFileSync(keyFile, data, { mode: 0o600, flag: 'wx' })
      } finally { generated.fill(0) }
    }
    if (!check(keyFile)) throw new Error()
    if (!this.#key) {
      const data = readFileSync(keyFile)
      const key = process.platform === 'win32' ? windowsKey(data, false) : data
      if (key.length !== 32) throw new Error()
      this.#key = key
    }
    return this.#key
  }

  #entry(origin: string) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin || url.port) throw new Error()
    const key = this.#initialize()
    const id = createHmac('sha256', key).update('login-id-v1:' + origin).digest('hex')
    const file = join(this.#folder, id + '.key')
    const bytes = check(file) ? readFileSync(file) : undefined
    const version = bytes ? createHash('sha256').update(bytes).digest('hex') : ''
    return { file, bytes, key, version, aad: Buffer.from('ghosyn-browser-v1:' + origin) }
  }

  version(origin: string) {
    // Inspecting a login page never provisions a key or creates files.
    if (!this.#folder || !check(this.#folder, true)) return ''
    return this.#entry(origin).version
  }

  save(origin: string, pair: LoginPair, expected: string) {
    const { file, key, aad, version } = this.#entry(origin)
    if (version !== expected || (!version && readdirSync(this.#folder).length > 128)) throw new Error()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad)
    const plain = Buffer.from(JSON.stringify(loginPair.parse(pair)))
    try {
      const body = Buffer.concat([cipher.update(plain), cipher.final()])
      const tmp = file + '.' + randomBytes(12).toString('hex') + '.key'
      writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), body]), { flag: 'wx', mode: 0o600 })
      try { renameSync(tmp, file) } catch { unlinkSync(tmp); throw new Error() }
    } finally { plain.fill(0) }
  }

  forget(origin: string, expected: string) {
    const entry = this.#entry(origin)
    if (!expected || expected !== entry.version) throw new Error()
    unlinkSync(entry.file)
  }

  async submit(origin: string, expected: string, send: (pair: LoginPair) => Promise<void>) {
    const { key, aad, bytes, version } = this.#entry(origin)
    if (!bytes || bytes.length < 29 || !expected || expected !== version) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decipher.setAAD(aad)
    decipher.setAuthTag(bytes.subarray(12, 28))
    const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
    try { await send(loginPair.parse(JSON.parse(plain.toString('utf8')))) }
    finally { plain.fill(0) }
  }

  close() { this.#key?.fill(0); this.#key = undefined }
}
