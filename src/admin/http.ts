/**
 * Admin API 共享 HTTP 协议、文件受限访问与 Zod 校验辅助模块。
 */
import { spawn } from 'node:child_process'
import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync, type Stats } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { AdminError, type AdminIssue, type TicketSummaryView } from './host.ts'
import type { TicketFileContentResponse, TicketFileScope, TicketFileTreeEntry, TicketFileTreeResponse } from '../shared/api-types.ts'
import { ticketStatusLabel } from './labels.ts'
import { SESSION_MAX_AGE_SEC } from './session-policy.ts'

export const API_PREFIX = '/api'
export const MAX_BODY = 1_000_000
export { SESSION_MAX_AGE_SEC }
export const MAX_TEXT_FILE = 200 * 1024
export const MAX_LISTED_FILES = 1000
export const MAX_TREE_ITEMS = 500
/** 内联图片预览大小上限。 */
export const MAX_RAW_FILE = 10 * 1024 * 1024
/** 附件直接下载大小上限。 */
export const MAX_DOWNLOAD_FILE = 200 * 1024 * 1024

/** 允许内联预览的图片后缀（刻意排除 SVG，防止脚本执行）。 */
export const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}

export const SECURITY_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:",
}

export function securityHeaders(): Record<string, string> {
  if (process.env.SA_ALLOW_IFRAME !== '1') return SECURITY_HEADERS
  return {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:",
  }
}

export interface BodyResult {
  ok: boolean
  text?: string
  reason?: 'too_large' | 'read_error'
}

export function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

export function cookieValue(headerText: string, name: string): string | undefined {
  for (const part of headerText.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    const value = part.slice(index + 1).trim()
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return undefined
}

export function readBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<BodyResult> {
  return new Promise(resolveBody => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false
    const finish = (result: BodyResult): void => {
      if (settled) return
      settled = true
      resolveBody(result)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(tooLarge ? { ok: false, reason: 'too_large' } : { ok: true, text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => finish({ ok: false, reason: 'read_error' }))
    req.on('aborted', () => finish({ ok: false, reason: 'read_error' }))
  })
}

export async function parseJsonBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> {
  const result = await readBody(req, maxBytes)
  if (!result.ok) {
    const limitMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)))
    throw result.reason === 'too_large'
      ? new AdminError('body_too_large', `请求内容太大（上限 ${limitMb}MB）。`, 413)
      : new AdminError('body_read_error', '读取请求内容失败，请重试。', 400)
  }
  const text = result.text ?? ''
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new AdminError('invalid_json', '请求内容不是有效的 JSON。', 400)
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    ...securityHeaders(),
    ...headers,
  })
  res.end(payload)
}

export function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function attachmentHeader(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 120) || 'download'
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRFC5987(name)}`
}

export function serveDownload(res: ServerResponse, file: string, name: string, size: number): void {
  if (size > MAX_DOWNLOAD_FILE) {
    sendJson(res, 413, { error: 'too_large', message: '这个文件超过 200 MB，不能直接下载。' })
    return
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(size),
    'content-disposition': attachmentHeader(name),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  const stream = createReadStream(file)
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy()
  })
  stream.pipe(res)
}

export function serveTarArchive(res: ServerResponse, dir: string, name: string): void {
  const child = spawn('tar', ['-czf', '-', '-C', dir, '.'])
  child.stderr.resume()
  child.once('error', () => {
    if (res.headersSent) res.destroy()
    else sendJson(res, 500, { error: 'archive_failed', message: '打包失败，请稍后重试。' })
  })
  child.once('spawn', () => {
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-disposition': attachmentHeader(name),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    child.stdout.pipe(res)
  })
  child.once('close', code => {
    if (code !== 0 && !res.writableEnded) res.destroy()
  })
  res.on('close', () => {
    if (child.exitCode === null && !child.killed) child.kill()
  })
}

function cookiePolicy(req?: IncomingMessage): string {
  const socket = req?.socket
  const ip = socket?.remoteAddress?.toLowerCase()
  const proxy = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
  const proto = req && proxy ? header(req, 'x-forwarded-proto').split(',').at(-1)?.trim().toLowerCase() : ''
  const tls = (socket && 'encrypted' in socket && socket.encrypted === true) || proto === 'https'
  if (process.env.SA_ALLOW_IFRAME !== '1') return tls ? 'SameSite=Strict; Secure' : 'SameSite=Strict'
  return tls ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax'
}

export function sessionCookie(token: string, req?: IncomingMessage): string {
  return `sa_session=${token}; HttpOnly; ${cookiePolicy(req)}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`
}

export function clearSessionCookie(req?: IncomingMessage): string {
  return `sa_session=; HttpOnly; ${cookiePolicy(req)}; Path=/; Max-Age=0`
}

export function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(Math.max(Math.trunc(parsed), min), max)
}

export function optionalCursor(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined
}

export function decodeSegment(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

export function isWrite(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
}

function describeExpected(expected: string): string {
  switch (expected) {
    case 'int': return '整数'
    case 'number': return '数字'
    case 'string': return '字符串'
    case 'boolean': return '布尔值'
    case 'object': return '对象'
    case 'array': return '数组'
    default: return expected
  }
}

export function issueMessage(issue: z.ZodIssue): string {
  if (/[一-龥]/.test(issue.message)) return issue.message
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined ? '缺少必填字段' : `类型不正确：期望${describeExpected(issue.expected)}`
    case 'too_small':
      if (issue.origin === 'string') return issue.inclusive === false ? `长度必须大于 ${issue.minimum}` : `长度不能小于 ${issue.minimum}`
      if (issue.origin === 'array') return `至少需要 ${issue.minimum} 项`
      return issue.inclusive === false ? `必须大于 ${issue.minimum}` : `不能小于 ${issue.minimum}`
    case 'too_big':
      if (issue.origin === 'string') return issue.inclusive === false ? `长度必须小于 ${issue.maximum}` : `长度不能超过 ${issue.maximum}`
      if (issue.origin === 'array') return `最多允许 ${issue.maximum} 项`
      return issue.inclusive === false ? `必须小于 ${issue.maximum}` : `不能超过 ${issue.maximum}`
    case 'invalid_format':
      return issue.format === 'url' ? '必须是有效的地址' : '格式不正确'
    case 'unrecognized_keys':
      return `不支持的字段：${issue.keys.join('、')}`
    case 'custom':
      return '取值不符合要求'
    case 'invalid_union':
      return '取值不符合任何允许的形式'
    case 'not_multiple_of':
      return `必须是 ${String(issue.divisor)} 的倍数`
    default:
      return '格式不正确'
  }
}

export function issuesOf(error: z.ZodError): AdminIssue[] {
  return error.issues.map(issue => ({
    path: issue.path.map(String).join('.'),
    message: issueMessage(issue),
  }))
}

export function invalid(res: ServerResponse, issues: AdminIssue[]): void {
  sendJson(res, 400, { error: 'invalid', message: '提交的内容有误，请检查标出来的字段。', issues })
}

export function invalidWithHint(res: ServerResponse, error: z.ZodError, fields: readonly string[]): void {
  const issues = issuesOf(error)
  const hit = error.issues.find(issue => fields.includes(String(issue.path[0] ?? '')))
  sendJson(res, 400, {
    error: 'invalid',
    message: hit === undefined ? '提交的内容有误，请检查标出来的字段。' : issueMessage(hit),
    issues,
  })
}

export function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) repeated.add(value)
    seen.add(value)
  }
  return [...repeated]
}

export function relativeSegments(input: string): string[] | undefined {
  if (input === '' || input === '.') return []
  if (input.includes('\0') || input.includes('\\')) return undefined
  if (input.startsWith('/')) return undefined
  if (/^[A-Za-z]:/.test(input)) return undefined
  const segments = input.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.some(segment => segment === '..')) return undefined
  return segments
}

function canonical(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function isInside(root: string, target: string): boolean {
  const base = canonical(root)
  const value = canonical(target)
  return value === base || value.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

function readPrefix(file: string, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const buffer = Buffer.allocUnsafe(length)
  const fd = openSync(file, 'r')
  try {
    const read = readSync(fd, buffer, 0, length, 0)
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false
  let controls = 0
  for (const byte of buffer) {
    if (byte === 0) return true
    if (byte < 7 || (byte > 13 && byte < 32)) controls += 1
  }
  return controls / buffer.length > 0.1
}

/** 通用沙箱目录文件浏览与下载（工单工作区与项目树共用）。 */
export function handleFilesInRoot(res: ServerResponse, root: string, requested: string, raw: boolean, download: boolean): void {
  const segments = relativeSegments(requested)
  if (segments === undefined) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，只能查看任务工作区里的文件。' })
    return
  }
  const path = segments.join('/')
  const name = segments.at(-1) ?? ''
  const empty = { exists: false, type: 'dir' as const, path, name, entries: [] as unknown[] }
  if (root === '') {
    sendJson(res, 200, empty)
    return
  }

  let realRoot: string
  try { realRoot = realpathSync(root) } catch { sendJson(res, 200, empty); return }
  let rootStat
  try { rootStat = statSync(realRoot) } catch { sendJson(res, 200, empty); return }
  if (!rootStat.isDirectory()) { sendJson(res, 200, empty); return }

  const candidate = segments.length === 0 ? realRoot : resolve(realRoot, ...segments)
  if (!isInside(realRoot, candidate)) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，只能查看任务工作区里的文件。' })
    return
  }

  let real: string
  try { real = realpathSync(candidate) } catch { sendJson(res, 200, empty); return }
  if (!isInside(realRoot, real)) {
    sendJson(res, 403, { error: 'forbidden', message: '这个路径超出了任务的工作区。' })
    return
  }

  let info
  try { info = statSync(real) } catch { sendJson(res, 200, empty); return }

  if (info.isDirectory()) {
    let dirents
    try { dirents = readdirSync(real, { withFileTypes: true }).slice(0, MAX_LISTED_FILES) }
    catch { throw new AdminError('read_failed', '无法读取这个文件夹。', 500) }
    const entries = dirents.map(dirent => {
      const full = resolve(real, dirent.name)
      let type: 'dir' | 'file' = dirent.isDirectory() ? 'dir' : 'file'
      let size: number | undefined
      if (dirent.isSymbolicLink()) {
        try {
          const target = statSync(full)
          type = target.isDirectory() ? 'dir' : 'file'
          if (target.isFile()) size = target.size
        } catch {
          type = 'file'
        }
      } else if (dirent.isFile()) {
        try { size = statSync(full).size } catch { size = undefined }
      }
      return { name: dirent.name, type, ...(size === undefined ? {} : { size }) }
    })
    entries.sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name, 'zh-CN'))
    sendJson(res, 200, { exists: true, type: 'dir', path, name, entries })
    return
  }

  if (!info.isFile()) { sendJson(res, 200, empty); return }

  if (download) {
    let link = false
    try { link = lstatSync(candidate).isSymbolicLink() } catch { link = false }
    if (link) {
      sendJson(res, 400, { error: 'invalid_path', message: '符号链接不能下载。' })
      return
    }
    serveDownload(res, real, name, info.size)
    return
  }

  const length = Math.min(info.size, MAX_TEXT_FILE)
  let prefix: Buffer
  try { prefix = readPrefix(real, length) }
  catch { throw new AdminError('read_failed', '无法读取这个文件。', 500) }
  const base = {
    exists: true,
    type: 'file',
    path,
    name,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
  }
  if (raw) {
    const mime = IMAGE_MIME[extname(name).toLowerCase()]
    if (mime === undefined) {
      sendJson(res, 415, { error: 'not_previewable', message: '只有图片可以直接预览。' })
      return
    }
    if (info.size > MAX_RAW_FILE) {
      sendJson(res, 413, { error: 'too_large', message: '这张图太大，不能在线预览。' })
      return
    }
    let body: Buffer
    try { body = readFileSync(real) }
    catch { throw new AdminError('read_failed', '无法读取这个文件。', 500) }
    res.writeHead(200, {
      'content-type': mime,
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    })
    res.end(body)
    return
  }
  if (looksBinary(prefix)) {
    sendJson(res, 200, { ...base, binary: true })
    return
  }
  sendJson(res, 200, { ...base, text: prefix.toString('utf8'), truncated: info.size > MAX_TEXT_FILE })
}

const NOISE_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.vite',
  'build',
  '.next',
  'coverage',
  '__pycache__',
  '.turbo',
  '.cache',
])

const SENSITIVE_DIR_OR_FILE_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.kube'])
const SENSITIVE_VAULT_RE = /^vault\./i

function isSensitiveSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  if (SENSITIVE_DIR_OR_FILE_NAMES.has(lower)) return true
  if (lower.startsWith('.env')) return true
  if (SENSITIVE_VAULT_RE.test(segment)) return true
  return false
}

function isWriteBlockedSegment(segment: string): boolean {
  if (isSensitiveSegment(segment)) return true
  const lower = segment.toLowerCase()
  return lower === '.git' || lower === 'node_modules'
}

function relativePathSegmentsOf(realRoot: string, realTarget: string): string[] {
  const rel = relative(realRoot, realTarget)
  if (!rel || rel === '.') return []
  return rel.split(/[\\/]+/).filter(Boolean)
}

function hasVisibleChildren(dirPath: string, realRoot: string, showHidden: boolean): boolean {
  try {
    const dir = opendirSync(dirPath)
    try {
      while (true) {
        const entry = dir.readSync()
        if (!entry) return false
        if (isSensitiveSegment(entry.name)) continue
        if (!showHidden && entry.name.startsWith('.')) continue
        if (entry.isSymbolicLink()) {
          try {
            const realEntry = realpathSync(join(dirPath, entry.name))
            if (!isInside(realRoot, realEntry)) continue
            if (relativePathSegmentsOf(realRoot, realEntry).some(isSensitiveSegment)) continue
          } catch {
            continue
          }
        }
        return true
      }
    } finally {
      dir.closeSync()
    }
  } catch {
    return false
  }
}

const TEXT_MIME_BY_EXT: Record<string, string> = {
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.mts': 'text/typescript; charset=utf-8',
  '.cts': 'text/typescript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.go': 'text/x-go; charset=utf-8',
  '.rs': 'text/x-rust; charset=utf-8',
  '.sql': 'text/x-sql; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.wasm': 'application/wasm',
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.txt': 'plaintext',
  '.log': 'plaintext',
  '.csv': 'csv',
}

function detectCodeLanguage(relPath: string, ext: string): string {
  const lowerName = basename(relPath).toLowerCase()
  if (lowerName === 'dockerfile') return 'dockerfile'
  if (lowerName === 'makefile') return 'makefile'
  return LANGUAGE_BY_EXT[ext] ?? 'plaintext'
}

/** R1 工作台文件检查器：单层目录懒加载树（上限 500 项，过滤敏感凭据并标记噪音目录）。 */
export function handleTicketFileTree(
  res: ServerResponse,
  params: {
    root: string
    rootLabel: string
    scope: TicketFileScope
    availableScopes: TicketFileScope[]
    requestedPath: string
    showHidden: boolean
  },
): void {
  const { root, rootLabel, scope, availableScopes, requestedPath, showHidden } = params
  const segments = relativeSegments(requestedPath)
  if (segments === undefined) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，禁止包含 ..、反斜杠或空字节。' })
    return
  }
  if (segments.some(isSensitiveSegment)) {
    sendJson(res, 403, { error: 'forbidden', message: '出于安全策略，禁止访问敏感凭据目录或文件。' })
    return
  }

  const relPath = segments.join('/')
  const emptyTree: TicketFileTreeResponse = {
    scope,
    availableScopes,
    rootLabel,
    path: relPath,
    items: [],
    truncated: false,
  }
  if (!root) {
    if (segments.length === 0) sendJson(res, 200, emptyTree)
    else sendJson(res, 404, { error: 'not_found', message: '找不到指定目录。' })
    return
  }

  let realRoot: string
  try {
    realRoot = realpathSync(root)
    if (!statSync(realRoot).isDirectory()) {
      sendJson(res, 200, emptyTree)
      return
    }
  } catch {
    if (segments.length === 0) sendJson(res, 200, emptyTree)
    else sendJson(res, 404, { error: 'not_found', message: '找不到指定目录。' })
    return
  }

  const candidate = segments.length === 0 ? realRoot : resolve(realRoot, ...segments)
  if (!isInside(realRoot, candidate)) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，只能查看允许根目录内的文件。' })
    return
  }

  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '找不到指定目录。' })
    return
  }
  if (!isInside(realRoot, real)) {
    sendJson(res, 403, { error: 'forbidden', message: '禁止通过符号链接逃逸访问工作区之外的目录。' })
    return
  }
  if (relativePathSegmentsOf(realRoot, real).some(isSensitiveSegment)) {
    sendJson(res, 403, { error: 'forbidden', message: '出于安全策略，禁止访问敏感凭据目录。' })
    return
  }

  let dirStat: Stats
  try {
    dirStat = statSync(real)
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '无法读取指定目录。' })
    return
  }
  if (!dirStat.isDirectory()) {
    sendJson(res, 400, { error: 'not_directory', message: '指定路径不是目录。' })
    return
  }

  let dirents
  try {
    dirents = readdirSync(real, { withFileTypes: true })
  } catch {
    throw new AdminError('read_failed', '无法读取这个文件夹。', 500)
  }

  // 当用户显式进入噪音目录（如 `.git` 或 `node_modules`）时允许只读展开其内容
  const insideExplicitNoise = segments.some(seg => NOISE_DIR_NAMES.has(seg))
  const entries: TicketFileTreeEntry[] = []

  for (const dirent of dirents) {
    if (isSensitiveSegment(dirent.name)) continue
    if (!showHidden && !insideExplicitNoise && dirent.name.startsWith('.')) continue

    const full = join(real, dirent.name)
    let st: Stats
    let entryReal: string
    if (dirent.isSymbolicLink()) {
      try {
        entryReal = realpathSync(full)
        if (!isInside(realRoot, entryReal)) continue
        if (relativePathSegmentsOf(realRoot, entryReal).some(isSensitiveSegment)) continue
        st = statSync(entryReal)
      } catch {
        continue
      }
    } else {
      try {
        st = statSync(full)
        entryReal = full
      } catch {
        continue
      }
    }

    const kind: 'dir' | 'file' = st.isDirectory() ? 'dir' : 'file'
    const entryPath = relPath ? `${relPath}/${dirent.name}` : dirent.name
    const rawExt = kind === 'file' ? extname(dirent.name).slice(1).toLowerCase() : ''
    const isIgnored = NOISE_DIR_NAMES.has(dirent.name) || NOISE_DIR_NAMES.has(dirent.name.toLowerCase())

    entries.push({
      name: dirent.name,
      path: entryPath,
      kind,
      size: kind === 'dir' ? 0 : st.size,
      mtime: st.mtime.toISOString(),
      ...(rawExt ? { ext: rawExt } : {}),
      ...(kind === 'dir' ? { hasChildren: hasVisibleChildren(entryReal, realRoot, showHidden || isIgnored) } : {}),
      ...(isIgnored ? { ignored: true } : {}),
    })
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    const aIgnored = Boolean(a.ignored)
    const bIgnored = Boolean(b.ignored)
    if (aIgnored !== bIgnored) return aIgnored ? 1 : -1
    return a.name.localeCompare(b.name, 'zh-CN')
  })

  const truncated = entries.length > MAX_TREE_ITEMS
  const items = truncated ? entries.slice(0, MAX_TREE_ITEMS) : entries

  sendJson(res, 200, {
    scope,
    availableScopes,
    rootLabel,
    path: relPath,
    items,
    truncated,
  } satisfies TicketFileTreeResponse)
}

/** R1 工作台文件检查器：安全读取文件内容（文本/超长截断/光栅图/SVG源码/二进制下载）。 */
export function handleTicketFileContent(
  res: ServerResponse,
  params: {
    ticketId: string
    root: string
    scope: TicketFileScope
    requestedPath: string
    raw: boolean
    download: boolean
  },
): void {
  const { ticketId, root, scope, requestedPath, raw, download } = params
  const segments = relativeSegments(requestedPath)
  if (segments === undefined || segments.length === 0) {
    sendJson(res, 400, { error: 'invalid_path', message: '请提供合法的文件相对路径。' })
    return
  }
  if (segments.some(isSensitiveSegment)) {
    sendJson(res, 403, { error: 'forbidden', message: '出于安全策略，禁止读取敏感凭据文件。' })
    return
  }

  let realRoot: string
  try {
    realRoot = realpathSync(root)
    if (!statSync(realRoot).isDirectory()) {
      sendJson(res, 404, { error: 'not_found', message: '根目录不存在。' })
      return
    }
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '根目录不存在。' })
    return
  }

  const candidate = resolve(realRoot, ...segments)
  if (!isInside(realRoot, candidate)) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，只能查看允许根目录内的文件。' })
    return
  }

  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '找不到指定文件。' })
    return
  }
  if (!isInside(realRoot, real)) {
    sendJson(res, 403, { error: 'forbidden', message: '禁止通过符号链接逃逸读取工作区之外的文件。' })
    return
  }
  if (relativePathSegmentsOf(realRoot, real).some(isSensitiveSegment)) {
    sendJson(res, 403, { error: 'forbidden', message: '出于安全策略，禁止读取敏感凭据文件。' })
    return
  }

  let info: Stats
  try {
    info = statSync(real)
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '找不到指定文件。' })
    return
  }
  if (!info.isFile()) {
    sendJson(res, 400, { error: 'invalid_path', message: '目标路径不是普通文件。' })
    return
  }

  const fileName = segments.at(-1) ?? basename(real)
  if (download) {
    let isLink = false
    try { isLink = lstatSync(candidate).isSymbolicLink() } catch { isLink = false }
    if (isLink) {
      sendJson(res, 403, { error: 'forbidden', message: '禁止直接下载符号链接文件。' })
      return
    }
    serveDownload(res, real, fileName, info.size)
    return
  }

  const ext = extname(fileName).toLowerCase()
  const imageMime = IMAGE_MIME[ext]

  if (raw) {
    if (!imageMime) {
      sendJson(res, 415, { error: 'not_previewable', message: '只有受支持的光栅图片可以直接预览。' })
      return
    }
    if (info.size > MAX_RAW_FILE) {
      sendJson(res, 413, { error: 'too_large', message: '图片文件超过 10 MB，请下载后查看。' })
      return
    }
    let body: Buffer
    try { body = readFileSync(real) }
    catch { throw new AdminError('read_failed', '无法读取这个文件。', 500) }
    res.writeHead(200, {
      'content-type': imageMime,
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    })
    res.end(body)
    return
  }

  const relPath = segments.join('/')
  const queryStr = `scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(relPath)}`
  const rawUrl = `api/tickets/${encodeURIComponent(ticketId)}/files/content?${queryStr}&raw=1`
  const downloadUrl = `api/tickets/${encodeURIComponent(ticketId)}/files/content?${queryStr}&download=1`
  const mtime = info.mtime.toISOString()

  if (imageMime) {
    sendJson(res, 200, {
      ok: true,
      kind: 'image',
      path: relPath,
      size: info.size,
      mime: imageMime,
      rawUrl,
      downloadUrl,
      mtime,
    } satisfies TicketFileContentResponse)
    return
  }

  const length = Math.min(info.size, MAX_TEXT_FILE)
  let prefix: Buffer
  try { prefix = readPrefix(real, length) }
  catch { throw new AdminError('read_failed', '无法读取这个文件。', 500) }

  if (looksBinary(prefix.subarray(0, 8192))) {
    sendJson(res, 200, {
      ok: true,
      kind: 'binary',
      path: relPath,
      size: info.size,
      mime: TEXT_MIME_BY_EXT[ext] ?? 'application/octet-stream',
      downloadUrl,
      mtime,
    } satisfies TicketFileContentResponse)
    return
  }

  const truncated = info.size > MAX_TEXT_FILE
  let text = prefix.toString('utf8')
  if (truncated && text.endsWith('\uFFFD')) {
    text = text.slice(0, -1)
  }

  sendJson(res, 200, {
    ok: true,
    kind: 'text',
    path: relPath,
    size: info.size,
    mime: TEXT_MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8',
    language: detectCodeLanguage(relPath, ext),
    content: text,
    truncated,
    ...(truncated ? { downloadUrl } : {}),
    mtime,
  } satisfies TicketFileContentResponse)
}

/** R1 工作台文件检查器：受控写入文件内容（硬拦截 .git/、node_modules/、敏感凭据、软链与并发冲突）。 */
export function handleTicketFileSave(
  res: ServerResponse,
  params: {
    root: string
    requestedPath: string
    content: string
    expectedMtime?: string
  },
): void {
  const { root, requestedPath, content, expectedMtime } = params
  if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_FILE) {
    sendJson(res, 400, { error: 'too_large', message: '单次在线保存内容不能超过 200 KB。' })
    return
  }

  const segments = relativeSegments(requestedPath)
  if (segments === undefined || segments.length === 0) {
    sendJson(res, 400, { error: 'invalid_path', message: '请提供合法的文件相对路径。' })
    return
  }
  if (segments.some(isWriteBlockedSegment)) {
    sendJson(res, 403, { error: 'forbidden', message: '禁止写入 .git、node_modules 或敏感凭据路径。' })
    return
  }

  let realRoot: string
  try {
    const rootLink = lstatSync(root)
    if (rootLink.isSymbolicLink()) {
      // 允许根目录自身通过 realpath 解析，但后续路径段严禁任何软链
    }
    realRoot = realpathSync(root)
    if (!statSync(realRoot).isDirectory()) {
      sendJson(res, 404, { error: 'not_found', message: '目标根目录不存在。' })
      return
    }
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '目标根目录不存在。' })
    return
  }

  // 检查从 realRoot 向下到目标的每一个已存在路径段（含目标本身），严禁出现符号链接
  let walk = realRoot
  for (const seg of segments) {
    walk = join(walk, seg)
    try {
      const st = lstatSync(walk)
      if (st.isSymbolicLink()) {
        sendJson(res, 403, { error: 'forbidden', message: '禁止写入符号链接目标或包含符号链接祖先的路径。' })
        return
      }
    } catch {
      // 尚未创建的中间目录或文件
    }
  }

  const candidate = resolve(realRoot, ...segments)
  if (!isInside(realRoot, candidate)) {
    sendJson(res, 400, { error: 'invalid_path', message: '路径不合法，只能保存至允许的工作根目录内。' })
    return
  }

  const parentDir = dirname(candidate)
  try {
    const parentStat = lstatSync(parentDir)
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      sendJson(res, 403, { error: 'forbidden', message: '目标父目录不合法或包含符号链接。' })
      return
    }
    const realParent = realpathSync(parentDir)
    if (!isInside(realRoot, realParent) || relativePathSegmentsOf(realRoot, realParent).some(isWriteBlockedSegment)) {
      sendJson(res, 403, { error: 'forbidden', message: '目标目录超出允许范围或命中写入禁区。' })
      return
    }
  } catch {
    // 父目录不存在时允许安全创建（已逐段校验不含敏感名与软链）
  }

  let existing: Stats | undefined
  try {
    existing = lstatSync(candidate)
  } catch {
    existing = undefined
  }

  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      sendJson(res, 403, { error: 'forbidden', message: '禁止写入符号链接文件。' })
      return
    }
    if (!existing.isFile()) {
      sendJson(res, 400, { error: 'invalid_path', message: '目标路径不是普通文件。' })
      return
    }
    let realTarget: string
    try {
      realTarget = realpathSync(candidate)
    } catch {
      sendJson(res, 404, { error: 'not_found', message: '找不到目标文件。' })
      return
    }
    if (!isInside(realRoot, realTarget) || relativePathSegmentsOf(realRoot, realTarget).some(isWriteBlockedSegment)) {
      sendJson(res, 403, { error: 'forbidden', message: '目标文件超出允许范围或命中写入禁区。' })
      return
    }
    if (expectedMtime !== undefined && expectedMtime !== '' && existing.mtime.toISOString() !== expectedMtime) {
      sendJson(res, 409, {
        error: 'conflict',
        message: '文件已被其他操作修改（修改时间不一致），请先刷新最新内容后再保存。',
        currentMtime: existing.mtime.toISOString(),
      })
      return
    }
  } else {
    if (expectedMtime !== undefined && expectedMtime !== '') {
      sendJson(res, 409, {
        error: 'conflict',
        message: '目标文件已不存在或已被移动，请先刷新目录树。',
      })
      return
    }
    mkdirSync(parentDir, { recursive: true })
  }

  try {
    writeFileSync(candidate, content, 'utf8')
  } catch {
    throw new AdminError('write_failed', '保存文件失败，请检查磁盘空间或文件权限。', 500)
  }

  const saved = statSync(candidate)
  sendJson(res, 200, {
    ok: true,
    path: segments.join('/'),
    size: saved.size,
    mtime: saved.mtime.toISOString(),
  })
}

export function labelSummary(item: TicketSummaryView): TicketSummaryView & { stageLabel: string; stageHint: string } {
  const label = ticketStatusLabel(item)
  return { ...item, stageLabel: label.label, stageHint: label.hint }
}

/** 密钥名通用正则校验。 */
export const SecretNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, '名称只能是大写字母、数字和下划线，以字母开头，最长 64 位')
