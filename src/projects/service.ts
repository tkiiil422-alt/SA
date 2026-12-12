/**
 * The project library: chunked resumable uploads, the extraction queue, project rows, and the ticket hand-off.
 *
 * Uploads stream straight to `<root>/.uploads/<id>.part`; the JSON beside it records how many bytes were committed, so a
 * client can resume after a crash or a dropped connection. Extraction runs one project at a time in the background, and
 * `finish` returns before it starts. Nothing from an archive is executed.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { AdminError } from '../admin/host.ts'
import { extractArchive, ExtractError, type ExtractLimits, type ExtractResult } from './extract.ts'
import { ProjectHistory, type ChangeSummary, type DeleteSnapshotResult, type Snapshot } from './history.ts'
import { materializeProject, writeAgentsFile } from './materialize.ts'
import { buildProfile, type ProjectProfile } from './profile.ts'
import { ProjectStore, type ProjectMode, type ProjectRecord, type ProjectSourceType, type ProjectStatus } from './store.ts'
import { TicketReviewStore } from './review-store.ts'
import { commitWorktreeChanges, fetchWorktreePrFeedback, inspectTicketDiff, inspectTicketFileDiff, mergeWorktreeBranch, prepareWorktree, pushWorktreeBranch } from './worktree.ts'
import type { TicketDiffResponse, TicketFileDiffResponse, TicketReviewComment, TicketReviewState } from '../shared/api-types.ts'

export type { ProjectMode, ProjectSourceType } from './store.ts'
export type { ChangeSummary, DeleteSnapshotResult, Snapshot } from './history.ts'

/** The chunk size the console and the CLI use. */
export const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024
const MIB = 1024 * 1024
const HOUR_MS = 60 * 60 * 1000
const STALE_UPLOAD_MS = 24 * HOUR_MS
const UPLOAD_ID = /^u_[A-Za-z0-9]{1,32}$/
const PROJECT_ID = /^p_[A-Za-z0-9]{1,32}$/
const PROFILE_FILE = 'profile.json'

export interface ProjectLimits {
  maxUploadMb: number
  maxExtractMb: number
  maxFiles: number
}

export interface UploadInfo {
  uploadId: string
  name: string
  size: number
  received: number
  state: 'uploading' | 'uploaded'
}

interface UploadMeta {
  uploadId: string
  name: string
  size: number
  received: number
  createdAt: string
}

export interface UploadCreateInput {
  name: string
  size: number
}

export interface ProjectListItem {
  id: string
  name: string
  status: ProjectStatus
  sourceType: ProjectSourceType
  githubRepo?: string
  githubBranch?: string
  lastSyncedAt?: string
  lastCommit?: string
  files: number
  bytes: number
  createdAt: string
  error?: string
}

export interface ProjectDetail extends ProjectListItem {
  sourceName: string
  archiveBytes: number
  updatedAt: string
  warnings: string[]
  progress: { done: number; total: number }
  profile?: ProjectProfile
}

export type GitRunner = (
  args: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>

export interface GithubSyncInput {
  repo: string
  branch?: string
  name?: string
  projectId?: string
  token?: string
  proxy?: string
}

export interface GithubSyncResult {
  projectId: string
  created: boolean
  repo: string
  branch: string
  commit: string
  files: number
  bytes: number
  lastSyncedAt: string
}

export interface TicketProjectView {
  id: string
  name: string
  /** True while the 2 GB tree is still being copied into the ticket's workspace. */
  preparing: boolean
  /** `direct`: the ticket edits the library tree itself instead of a private copy. */
  mode: ProjectMode
}

/** What the launcher needs after preparing a workspace. */
export interface PreparedWorkspace {
  /** Set in `direct` mode: the library tree the container mounts at `/workspace/project`. */
  directTree?: string
  /** Set in `worktree` mode: the main repo's `.git` dir mounted at the same host path so `git` works inside Podman. */
  worktreeGitDir?: string
  /** A best-effort step (the pre-task snapshot) failed; the ticket still runs. */
  warning?: string
}

/** A chunk whose `offset` did not match the committed length; the client resumes from `received`. */
export class UploadConflict extends Error {
  readonly received: number

  constructor(received: number) {
    super('offset_mismatch')
    this.name = 'UploadConflict'
    this.received = received
  }
}

export interface ProjectServiceOptions {
  /** The SQLite connection shared with the rest of the runtime. */
  db: import('node:sqlite').DatabaseSync
  /** `SA_PROJECTS_ROOT`; deliberately outside `state/` so daily backups stay small. */
  root: string
  /** Ticket workspace root, used only when a ticket is launched with a project. */
  workspaceRoot: string
  limits: () => ProjectLimits
  /** Test hook: lower the extraction thresholds without building gigabytes. */
  extractLimits?: Partial<ExtractLimits>
  now?: () => Date
  /** Test hook: stable ids. */
  idFactory?: (prefix: 'u_' | 'p_') => string
  /** Test hook: injectable git CLI runner for GitHub sync tests. */
  gitRunner?: GitRunner
  /** 动态代理环境变量提供器（由运行期 `options.proxy` 注入）。 */
  proxyEnv?: () => Record<string, string>
}

const GITHUB_SEG_RE = /^[A-Za-z0-9._-]{1,100}$/
const GIT_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/

/**
 * 规范化 GitHub 仓库地址或简写（支持 `owner/repo`、`https://github.com/owner/repo(.git)`、`git@github.com:owner/repo(.git)`），
 * 严格拒绝非 GitHub 地址、路径穿越与命令行参数注入。
 */
export function normalizeGithubRepo(raw: string): { slug: string; cloneUrl: string; defaultName: string } {
  const input = raw.trim()
  if (!input || input.startsWith('-') || /\s/.test(input) || input.includes('\\') || input.includes('\0')) {
    throw new AdminError('invalid', 'GitHub 仓库格式不合法，请输入 owner/repo 或 GitHub 仓库链接。', 400)
  }
  let pathPart = input
  if (/^https?:\/\//i.test(input)) {
    let url: URL
    try { url = new URL(input) } catch {
      throw new AdminError('invalid', 'GitHub 仓库链接格式有误。', 400)
    }
    if (url.hostname.toLowerCase() !== 'github.com' || url.username || url.password) {
      throw new AdminError('invalid', '目前仅支持同步 github.com 仓库地址，且链接中不能包含凭据。', 400)
    }
    pathPart = url.pathname.replace(/^\/+/, '')
  } else if (/^git@github\.com:/i.test(input)) {
    pathPart = input.slice('git@github.com:'.length)
  } else if (input.includes('://') || input.includes(':')) {
    throw new AdminError('invalid', '仅支持 owner/repo、https://github.com/... 或 git@github.com:... 格式。', 400)
  }

  pathPart = pathPart.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = pathPart.split('/').filter(Boolean)
  if (parts.length !== 2) {
    throw new AdminError('invalid', '请填写完整的 GitHub 仓库名（例如 owner/repo 或 https://github.com/owner/repo）。', 400)
  }
  const [owner, repo] = parts as [string, string]
  const validSeg = (s: string): boolean => GITHUB_SEG_RE.test(s) && !s.startsWith('-') && !s.startsWith('.') && !s.endsWith('.') && !s.includes('..')
  if (!validSeg(owner) || !validSeg(repo)) {
    throw new AdminError('invalid', 'GitHub 仓库所有者或仓库名包含非法字符。', 400)
  }
  const slug = `${owner}/${repo}`
  return {
    slug,
    cloneUrl: `https://github.com/${slug}.git`,
    defaultName: repo,
  }
}

function defaultGitRunner(
  args: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const maxBytes = 16 * 1024 * 1024
  const timeoutMs = opts.timeoutMs ?? 120_000
  return new Promise(resolve => {
    const child = spawn('git', [...args], {
      cwd: opts.cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env ?? {}) },
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outLen = 0
    let errLen = 0
    let timedOut = false
    let settled = false

    const killGroup = (): void => {
      if (child.pid === undefined) return
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch { /* fall back to direct child kill */ }
      }
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outLen < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - outLen)
        outChunks.push(slice)
        outLen += slice.length
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - errLen)
        errChunks.push(slice)
        errLen += slice.length
      }
    })

    const finish = (code: number, fallbackErr?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const rawStderr = Buffer.concat(errChunks).toString('utf8') || fallbackErr || ''
      const stderr = timedOut && !/timed out/i.test(rawStderr)
        ? `git operation timed out: ${rawStderr}`
        : rawStderr
      resolve({ code: timedOut ? (code || 124) : code, stdout, stderr })
    }

    child.on('error', err => finish(1, err.message))
    child.on('close', code => finish(code ?? 1))
  })
}

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)

function randomId(prefix: 'u_' | 'p_'): string {
  return `${prefix}${randomBytes(6).toString('hex')}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Uploads, extraction, project rows and the ticket hand-off. */
export class ProjectService {
  readonly root: string
  readonly reviews: TicketReviewStore
  private readonly workspaceRoot: string
  private readonly uploadsDir: string
  private readonly store: ProjectStore
  private readonly limits: () => ProjectLimits
  private readonly extractLimits: Partial<ExtractLimits>
  private readonly now: () => Date
  private readonly idFactory: (prefix: 'u_' | 'p_') => string
  private readonly gitRunner: GitRunner
  private readonly proxyEnv: (() => Record<string, string>) | undefined

  private readonly queue: string[] = []
  private running = false
  private readonly progress = new Map<string, { done: number; total: number }>()
  private readonly idleWaiters: (() => void)[] = []
  private readonly preparing = new Set<string>()
  private readonly copies = new Map<string, Promise<void>>()
  /** Upload ids with a chunk being written right now; a second concurrent PUT is refused with 409. */
  private readonly writing = new Set<string>()
  /** Project ids currently rewriting snapshot history (restore/delete); concurrent mutations are refused with 409. */
  private readonly historyMutating = new Set<string>()
  /** 正在同步的 GitHub 仓库或项目 ID 锁，防止并发覆盖冲突。 */
  private readonly syncing = new Set<string>()
  private readonly timers: NodeJS.Timeout[] = []

  constructor(options: ProjectServiceOptions) {
    this.root = options.root
    this.workspaceRoot = options.workspaceRoot
    this.uploadsDir = join(this.root, '.uploads')
    this.limits = options.limits
    this.extractLimits = options.extractLimits ?? {}
    this.now = options.now ?? (() => new Date())
    this.idFactory = options.idFactory ?? randomId
    this.gitRunner = options.gitRunner ?? defaultGitRunner
    this.proxyEnv = options.proxyEnv
    mkdirSync(this.uploadsDir, { recursive: true, mode: 0o700 })
    this.store = new ProjectStore(options.db)
    this.reviews = new TicketReviewStore(options.db)
    this.recover()
    this.cleanupStaleUploads()
    // The 24-hour rule is enforced while running too; unref so it never keeps the daemon alive.
    const timer = setInterval(() => this.cleanupStaleUploads(), HOUR_MS)
    timer.unref()
    this.timers.push(timer)
  }

  /** Stop the cleanup timer; extraction already queued still finishes. */
  close(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer)
  }

  // --- Restart recovery -------------------------------------------------------------------------------------------

  private metaPath(uploadId: string): string {
    return join(this.uploadsDir, `${uploadId}.json`)
  }

  private partPath(uploadId: string): string {
    return join(this.uploadsDir, `${uploadId}.part`)
  }

  private readMeta(uploadId: string): UploadMeta | undefined {
    if (!UPLOAD_ID.test(uploadId)) return undefined
    let text: string
    try {
      text = readFileSync(this.metaPath(uploadId), 'utf8')
    } catch {
      return undefined
    }
    try {
      const value = JSON.parse(text) as unknown
      if (!isRecord(value)) return undefined
      if (typeof value.uploadId !== 'string' || typeof value.name !== 'string') return undefined
      if (typeof value.size !== 'number' || typeof value.received !== 'number' || typeof value.createdAt !== 'string') return undefined
      return {
        uploadId: value.uploadId,
        name: value.name,
        size: value.size,
        received: value.received,
        createdAt: value.createdAt,
      }
    } catch {
      return undefined
    }
  }

  private writeMeta(meta: UploadMeta): void {
    const path = this.metaPath(meta.uploadId)
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(meta)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  }

  /**
   * After a crash the `.part` may be longer than the committed length (a chunk was written but its metadata was not
   * updated). The metadata is the source of truth, so the extra tail is cut off; a shorter file is adopted as-is.
   */
  private recover(): void {
    for (const record of this.store.list()) {
      if (record.status !== 'extracting') continue
      this.removeProjectData(record.id)
      this.store.update(record.id, {
        status: 'failed',
        error: '解压被中断，请重新上传。',
        updatedAt: this.now().toISOString(),
      })
    }
    let names: string[]
    try {
      names = readdirSync(this.uploadsDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const uploadId = name.slice(0, -'.json'.length)
      const meta = this.readMeta(uploadId)
      if (meta === undefined) {
        try {
          rmSync(join(this.uploadsDir, name), { force: true })
        } catch {
          // A leftover metadata file is harmless.
        }
        continue
      }
      let size = 0
      try {
        size = statSync(this.partPath(uploadId)).size
      } catch {
        rmSync(this.metaPath(uploadId), { force: true })
        continue
      }
      if (size > meta.received) {
        try {
          truncateSync(this.partPath(uploadId), meta.received)
        } catch {
          // If the truncate fails the next append still starts at the committed offset.
        }
      } else if (size < meta.received) {
        this.writeMeta({ ...meta, received: size })
      }
    }
  }

  /** Remove unfinished uploads older than 24 hours (and parts with no metadata). */
  cleanupStaleUploads(): void {
    const cutoff = this.now().getTime() - STALE_UPLOAD_MS
    let names: string[]
    try {
      names = readdirSync(this.uploadsDir)
    } catch {
      return
    }
    const known = new Set<string>()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const uploadId = name.slice(0, -'.json'.length)
      known.add(uploadId)
      const meta = this.readMeta(uploadId)
      if (meta === undefined) continue
      if (Date.parse(meta.createdAt) < cutoff) {
        this.removeUploadFiles(uploadId)
      }
    }
    for (const name of names) {
      if (!name.endsWith('.part')) continue
      const uploadId = name.slice(0, -'.part'.length)
      if (known.has(uploadId)) continue
      try {
        if (statSync(join(this.uploadsDir, name)).mtimeMs < cutoff) rmSync(join(this.uploadsDir, name), { force: true })
      } catch {
        // Another request may have removed it.
      }
    }
  }

  private removeUploadFiles(uploadId: string): void {
    for (const path of [this.partPath(uploadId), this.metaPath(uploadId)]) {
      try {
        rmSync(path, { force: true })
      } catch {
        // Best effort.
      }
    }
  }

  // --- Uploads ----------------------------------------------------------------------------------------------------

  /**
   * Create a staging upload. `size` is checked against `projects.maxUploadMb` (413) and three times the free disk space
   * is required (507). Nothing touches the project tree until `finish`.
   */
  createUpload(input: UploadCreateInput): { uploadId: string; chunkSize: number } {
    const limits = this.limits()
    if (input.size <= 0) throw new AdminError('invalid', '压缩包大小必须大于 0。', 400)
    const maxBytes = limits.maxUploadMb * MIB
    if (input.size > maxBytes) {
      throw new AdminError('too_large', `压缩包超过 ${limits.maxUploadMb} MB 上传上限，可在设置→项目里调高。`, 413)
    }
    const free = this.freeBytes(this.root)
    if (free !== undefined && free < input.size * 3) {
      throw new AdminError('no_space', `磁盘可用空间不足：上传需要约 ${Math.ceil(input.size * 3 / MIB)} MB（含解压余量），当前只剩 ${Math.floor(free / MIB)} MB。`, 507)
    }
    let uploadId = this.idFactory('u_')
    for (let attempt = 0; attempt < 5 && (existsSync(this.metaPath(uploadId)) || existsSync(this.partPath(uploadId))); attempt += 1) {
      uploadId = this.idFactory('u_')
    }
    if (existsSync(this.metaPath(uploadId)) || existsSync(this.partPath(uploadId))) {
      throw new AdminError('internal', '无法分配上传编号，请重试。', 500)
    }
    writeFileSync(this.partPath(uploadId), Buffer.alloc(0), { mode: 0o600 })
    const meta: UploadMeta = {
      uploadId,
      name: input.name.trim().slice(0, 255),
      size: input.size,
      received: 0,
      createdAt: this.now().toISOString(),
    }
    this.writeMeta(meta)
    return { uploadId, chunkSize: UPLOAD_CHUNK_SIZE }
  }

  private freeBytes(path: string): number | undefined {
    try {
      const stats = statfsSync(path)
      return Number(stats.bavail) * Number(stats.bsize)
    } catch {
      // statfs is unavailable on some Windows builds; the disk check is a guard, not a correctness requirement.
      return undefined
    }
  }

  uploadInfo(uploadId: string): UploadInfo | undefined {
    const meta = this.readMeta(uploadId)
    if (meta === undefined) return undefined
    return {
      uploadId,
      name: meta.name,
      size: meta.size,
      received: meta.received,
      state: meta.received >= meta.size ? 'uploaded' : 'uploading',
    }
  }

  /**
   * Append one raw chunk at `offset` (which must equal the committed length). The request stream is written as it
   * arrives; a chunk that would pass the declared size, the 8 MiB chunk limit, or the optional SHA-256 is rolled back by
   * truncating the staging file to the previous committed length, so a retry starts from the same offset.
   */
  async appendChunk(uploadId: string, offset: number, req: IncomingMessage, expectedSha?: string): Promise<{ received: number }> {
    const meta = this.readMeta(uploadId)
    if (meta === undefined) {
      req.resume()
      throw new AdminError('not_found', '找不到这个上传任务，请重新开始。', 404)
    }
    if (offset !== meta.received) {
      req.resume()
      throw new UploadConflict(meta.received)
    }
    if (meta.received >= meta.size) {
      req.resume()
      throw new AdminError('upload_finished', '这个压缩包已经上传完成。', 400)
    }
    // Two tabs (or a retry racing the original request) must never write the same .part at once. The second one is told
    // the committed length and can resume from there once the first finishes.
    if (this.writing.has(uploadId)) {
      req.resume()
      throw new UploadConflict(meta.received)
    }
    this.writing.add(uploadId)
    try {
      return await this.appendLocked(uploadId, meta, req, expectedSha)
    } finally {
      this.writing.delete(uploadId)
    }
  }

  /** The body of {@link appendChunk}; the caller holds the per-upload write lock. */
  private async appendLocked(
    uploadId: string,
    meta: UploadMeta,
    req: IncomingMessage,
    expectedSha?: string,
  ): Promise<{ received: number }> {
    const start = meta.received
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > UPLOAD_CHUNK_SIZE) {
      req.resume()
      throw new AdminError('chunk_too_large', '每次最多上传 8 MiB，请把压缩包分块上传。', 413)
    }
    if (Number.isFinite(contentLength) && start + contentLength > meta.size) {
      req.resume()
      throw new AdminError('too_large', '这一块超过了压缩包的声明大小，请重新开始上传。', 400)
    }

    const hash = createHash('sha256')
    const state = { written: 0 }
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        state.written += chunk.length
        if (state.written > UPLOAD_CHUNK_SIZE) return callback(new Error('chunk_too_large'))
        if (start + state.written > meta.size) return callback(new Error('past_declared_size'))
        hash.update(chunk)
        callback(null, chunk)
      },
    })

    try {
      await pipeline(req, limiter, createWriteStream(this.partPath(uploadId), { flags: 'r+', start }))
    } catch (error) {
      this.truncateQuiet(uploadId, start)
      const reason = error instanceof Error ? error.message : ''
      if (reason === 'chunk_too_large') {
        throw new AdminError('chunk_too_large', '每次最多上传 8 MiB，请把压缩包分块上传。', 413)
      }
      if (reason === 'past_declared_size') {
        throw new AdminError('too_large', '这一块超过了压缩包的声明大小，请重新开始上传。', 400)
      }
      throw new AdminError('upload_interrupted', '上传中途断开或出错了，请从已记录的进度继续。', 400)
    }

    // A request that did not deliver the promised bytes is treated as an interruption, never as a valid chunk.
    if (Number.isFinite(contentLength) && contentLength !== state.written) {
      this.truncateQuiet(uploadId, start)
      throw new AdminError('upload_interrupted', '这一块的字节数和声明的不一致，请重试。', 400)
    }
    if (expectedSha !== undefined && expectedSha.trim() !== '') {
      const actual = hash.digest('hex')
      if (expectedSha.trim().toLowerCase() !== actual) {
        this.truncateQuiet(uploadId, start)
        throw new AdminError('chunk_checksum', '这一块的校验值不对，请重新传这一块。', 400)
      }
    }

    // The write is committed only now: from here on the client's next offset is `start + written`.
    this.writeMeta({ ...meta, received: start + state.written })
    return { received: start + state.written }
  }

  private truncateQuiet(uploadId: string, length: number): void {
    try {
      truncateSync(this.partPath(uploadId), length)
    } catch {
      // The file may be gone (a concurrent delete); the metadata still records the committed length.
    }
  }

  /**
   * Validate the upload, move the archive into place and queue extraction. Returns immediately; the GET endpoint
   * reports `extracting` and progress until the tree is ready or the extraction fails.
   */
  finishUpload(uploadId: string, projectName?: string): { projectId: string } {
    const meta = this.readMeta(uploadId)
    if (meta === undefined) throw new AdminError('not_found', '找不到这个上传任务，请重新开始。', 404)
    if (meta.received !== meta.size) {
      throw new AdminError('incomplete', `上传还没完成（已收到 ${meta.received} / 共 ${meta.size} 字节）。`, 400)
    }

    let projectId = this.idFactory('p_')
    for (let attempt = 0; attempt < 5 && (existsSync(join(this.root, projectId)) || this.store.get(projectId) !== undefined); attempt += 1) {
      projectId = this.idFactory('p_')
    }
    if (existsSync(join(this.root, projectId)) || this.store.get(projectId) !== undefined) {
      throw new AdminError('internal', '无法分配项目编号，请重试。', 500)
    }
    const projectDir = join(this.root, projectId)
    mkdirSync(projectDir, { recursive: true, mode: 0o755 })
    const archive = join(projectDir, 'archive.zip')
    renameSync(this.partPath(uploadId), archive)
    rmSync(this.metaPath(uploadId), { force: true })

    const fallback = meta.name.replace(/\.zip$/i, '').trim()
    const name = (projectName?.trim() || fallback || '未命名项目').slice(0, 120)
    const now = this.now().toISOString()
    this.store.insert({
      id: projectId,
      name,
      sourceName: meta.name,
      sourceType: 'upload',
      archiveBytes: meta.size,
      files: 0,
      bytes: 0,
      status: 'extracting',
      warnings: [],
      createdAt: now,
      updatedAt: now,
    })
    this.progress.set(projectId, { done: 0, total: 0 })
    this.queue.push(projectId)
    void this.drain()
    return { projectId }
  }

  /** Remove an unfinished upload. A finished project is removed with {@link delete}. */
  cancelUpload(uploadId: string): boolean {
    if (this.readMeta(uploadId) === undefined) return false
    this.removeUploadFiles(uploadId)
    return true
  }

  // --- Extraction queue ------------------------------------------------------------------------------------------

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length > 0) {
        const projectId = this.queue.shift()!
        await this.extractOne(projectId)
      }
    } finally {
      this.running = false
      for (const resolveIdle of this.idleWaiters.splice(0)) resolveIdle()
    }
  }

  /** Resolves when the queue is empty; used by tests and the smoke script. */
  whenIdle(projectId?: string): Promise<void> {
    if (!this.running && (projectId === undefined || !this.queue.includes(projectId))) return Promise.resolve()
    return new Promise(resolveIdle => this.idleWaiters.push(resolveIdle))
  }

  private async extractOne(projectId: string): Promise<void> {
    const record = this.store.get(projectId)
    if (record === undefined || record.status !== 'extracting') return
    const projectDir = join(this.root, projectId)
    const archive = join(projectDir, 'archive.zip')
    const tree = join(projectDir, 'tree')
    const limits = this.limits()
    // Settings own the production quota; an explicit test limit may override it so tests never build gigabytes.
    const extractLimits: Partial<ExtractLimits> = {
      maxFiles: limits.maxFiles,
      maxExtractBytes: limits.maxExtractMb * MIB,
      ...this.extractLimits,
    }

    let result: ExtractResult
    try {
      result = await extractArchive({
        archivePath: archive,
        targetDir: tree,
        limits: extractLimits,
        onProgress: (done, total) => this.progress.set(projectId, { done, total }),
      })
    } catch (error) {
      const message = error instanceof ExtractError
        ? error.message
        : `解压失败：${describeError(error).slice(0, 200)}`
      this.store.update(projectId, {
        status: 'failed',
        error: message,
        updatedAt: this.now().toISOString(),
      })
      this.progress.set(projectId, { done: 0, total: 0 })
      rmSync(archive, { force: true })
      rmSync(tree, { recursive: true, force: true })
      return
    }

    // The profile is best effort: a readable tree must still become a ready project if the profile cannot be written.
    try {
      const profile = buildProfile(tree)
      writeFileSync(join(projectDir, PROFILE_FILE), `${JSON.stringify(profile)}\n`)
    } catch {
      // No profile: the detail view simply omits it.
    }
    this.store.update(projectId, {
      status: 'ready',
      files: result.files,
      bytes: result.bytes,
      warnings: result.warnings,
      error: null,
      updatedAt: this.now().toISOString(),
    })
    this.progress.set(projectId, { done: result.files, total: result.files })
    // The archive is only an input; keeping a second 800 MB copy is not useful.
    rmSync(archive, { force: true })
  }

  // --- Projects ---------------------------------------------------------------------------------------------------

  list(): ProjectListItem[] {
    return this.store.list().map(record => ({
      id: record.id,
      name: record.name,
      status: record.status,
      sourceType: record.sourceType ?? 'upload',
      ...(record.githubRepo ? { githubRepo: record.githubRepo } : {}),
      ...(record.githubBranch ? { githubBranch: record.githubBranch } : {}),
      ...(record.lastSyncedAt ? { lastSyncedAt: record.lastSyncedAt } : {}),
      ...(record.lastCommit ? { lastCommit: record.lastCommit } : {}),
      files: record.files,
      bytes: record.bytes,
      createdAt: record.createdAt,
      ...(record.error === undefined ? {} : { error: record.error }),
    }))
  }

  get(id: string): ProjectDetail | undefined {
    if (!PROJECT_ID.test(id)) return undefined
    const record = this.store.get(id)
    if (record === undefined) return undefined
    const progress = this.progress.get(id) ?? { done: record.files, total: record.files }
    let profile: ProjectProfile | undefined
    try {
      const text = readFileSync(join(this.root, id, PROFILE_FILE), 'utf8')
      const parsed = JSON.parse(text) as unknown
      if (isRecord(parsed)) profile = parsed as unknown as ProjectProfile
    } catch {
      profile = undefined
    }
    return {
      id: record.id,
      name: record.name,
      status: record.status,
      sourceType: record.sourceType ?? 'upload',
      ...(record.githubRepo ? { githubRepo: record.githubRepo } : {}),
      ...(record.githubBranch ? { githubBranch: record.githubBranch } : {}),
      ...(record.lastSyncedAt ? { lastSyncedAt: record.lastSyncedAt } : {}),
      ...(record.lastCommit ? { lastCommit: record.lastCommit } : {}),
      files: record.files,
      bytes: record.bytes,
      createdAt: record.createdAt,
      sourceName: record.sourceName,
      archiveBytes: record.archiveBytes,
      updatedAt: record.updatedAt,
      warnings: record.warnings,
      progress,
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(profile === undefined ? {} : { profile }),
    }
  }

  /** The `tree/` root for file browsing and downloads; only a ready project has one. */
  treeRoot(id: string): string | undefined {
    if (!PROJECT_ID.test(id)) return undefined
    const record = this.store.get(id)
    if (record === undefined || record.status !== 'ready') return undefined
    const tree = join(this.root, id, 'tree')
    return existsSync(tree) ? tree : undefined
  }

  /** Delete the directory, the row, and any trigger/ticket references. Tickets keep their own copies. */
  delete(id: string): boolean {
    if (!PROJECT_ID.test(id)) return false
    const record = this.store.get(id)
    if (record === undefined) return false
    const index = this.queue.indexOf(id)
    if (index >= 0) this.queue.splice(index, 1)
    this.progress.delete(id)
    this.removeProjectData(id)
    this.store.delete(id)
    return true
  }

  private removeProjectData(id: string): void {
    const directory = join(this.root, id)
    // Only names this service generated reach here; still require the id shape before a recursive remove.
    if (!PROJECT_ID.test(id)) return
    rmSync(directory, { recursive: true, force: true })
  }

  /** Throw a 400 with the reason when a project cannot be attached to a new ticket. */
  requireReady(id: string): ProjectRecord {
    if (!PROJECT_ID.test(id)) throw new AdminError('invalid', '项目编号不合法。', 400)
    const record = this.store.get(id)
    if (record === undefined) throw new AdminError('invalid', '找不到这个项目，请刷新项目列表。', 400)
    if (record.status === 'extracting' || record.status === 'uploading') {
      throw new AdminError('invalid', '项目还在准备中，请等解压完成后再开任务。', 400)
    }
    if (record.status === 'failed') {
      throw new AdminError('invalid', `项目没有准备好：${record.error ?? '解压失败'}，请重新上传。`, 400)
    }
    return record
  }

  // --- Ticket hand-off --------------------------------------------------------------------------------------------

  /** Remember the project a trigger asked for (and whether it edits the original); read by the launcher before the ticket exists. */
  setPending(triggerId: string, projectId: string, mode: ProjectMode = 'copy'): void {
    this.store.setPending(triggerId, projectId, mode)
  }

  /** Bind a ticket to a project; an omitted mode keeps the ticket's existing mode (or `copy`). */
  bindTicket(ticketId: string, projectId: string, mode?: ProjectMode): void {
    const resolved = mode ?? this.store.ticketEntry(ticketId)?.mode ?? 'copy'
    this.store.bindTicket(ticketId, projectId, this.now().toISOString(), resolved)
  }

  /** Drop a pending association when the request was not accepted and no ticket will ever be launched for it. */
  clearPendingTrigger(triggerId: string): void {
    this.store.clearPending([triggerId])
  }

  /** The project badge for a ticket, including whether its files are being copied right now. */
  ticketProject(ticketId: string, triggerId?: string): TicketProjectView | undefined {
    const entry = this.store.ticketEntry(ticketId)
      ?? (triggerId === undefined ? undefined : this.store.pendingEntry([triggerId]))
    if (entry === undefined) return undefined
    const record = this.store.get(entry.projectId)
    if (record === undefined) return undefined
    return { id: record.id, name: record.name, preparing: this.preparing.has(ticketId), mode: entry.mode }
  }

  /** Tickets ever launched on this project in `direct` mode (the caller filters the ones still open). */
  directTickets(projectId: string): string[] {
    return this.store.directTickets(projectId)
  }

  /**
   * Prepare `<workspace>/AGENTS.md` and the project files:
   * - `copy`（默认）：copy `tree/` to `<workspace>/project/` once;
   * - `direct`：snapshot the library tree, create an empty mount point, and return the tree for the launcher to mount.
   * Called from the launcher before the container starts. Concurrent calls for the same ticket share one copy.
   */
  async prepareWorkspace(ticketId: string, triggerIds: readonly string[]): Promise<PreparedWorkspace> {
    const workspace = join(this.workspaceRoot, ticketId)
    const entry = this.store.ticketEntry(ticketId) ?? this.store.pendingEntry(triggerIds)
    const record = entry === undefined ? undefined : this.store.get(entry.projectId)
    const tree = record?.status === 'ready' && entry !== undefined ? this.treeRoot(entry.projectId) : undefined
    const mode: ProjectMode = entry?.mode ?? 'copy'

    writeAgentsFile(workspace, tree !== undefined, mode)
    if (record !== undefined) this.store.bindTicket(ticketId, record.id, this.now().toISOString(), mode)
    if (triggerIds.length > 0) this.store.clearPending(triggerIds)
    if (tree === undefined || record === undefined) return {}

    if (mode === 'direct') {
      const mountPoint = join(workspace, 'project')
      mkdirSync(mountPoint, { recursive: true, mode: 0o755 })
      let warning: string | undefined
      try {
        const history = this.history(record.id)
        // A relaunch after an idle retirement keeps the first snapshot: it is the state before the ticket touched anything.
        if (await history.resolve(beforeRef(ticketId)) === undefined) {
          await history.snapshot(`任务 ${ticketId} 开始前（直接修改原件）`, beforeRef(ticketId))
        }
      } catch (error) {
        warning = `开始前快照失败：${describeError(error).slice(0, 200)}`
      }
      return { directTree: tree, ...(warning ? { warning } : {}) }
    }

    if (mode === 'worktree') {
      const existingWt = this.copies.get(ticketId)
      const gitDir = join(tree, '.git')
      if (existingWt !== undefined) {
        await existingWt
        return existsSync(gitDir) ? { worktreeGitDir: gitDir } : {}
      }
      let warning: string | undefined
      let usedWorktree = false
      const wtTask = (async (): Promise<void> => {
        this.preparing.add(ticketId)
        try {
          const wt = await prepareWorktree(tree, workspace, ticketId)
          usedWorktree = wt.usedWorktree
          if (!wt.usedWorktree) {
            warning = wt.warning
            this.store.bindTicket(ticketId, record.id, this.now().toISOString(), 'copy')
            await materializeProject(tree, workspace)
          }
        } finally {
          this.preparing.delete(ticketId)
          this.copies.delete(ticketId)
        }
      })()
      this.copies.set(ticketId, wtTask)
      await wtTask
      return {
        ...(usedWorktree && existsSync(gitDir) ? { worktreeGitDir: gitDir } : {}),
        ...(warning ? { warning } : {}),
      }
    }

    // The same ticket can be launched again after an idle retirement; the project copy happens only once.
    const existing = this.copies.get(ticketId)
    if (existing !== undefined) {
      await existing
      return {}
    }
    const copy = (async (): Promise<void> => {
      this.preparing.add(ticketId)
      try {
        await materializeProject(tree, workspace)
      } finally {
        this.preparing.delete(ticketId)
        this.copies.delete(ticketId)
      }
    })()
    this.copies.set(ticketId, copy)
    await copy
    return {}
  }

  /**
   * After a `direct` ticket ends: snapshot the result and summarise what changed since the ticket started.
   * Returns undefined for `copy` tickets or when no snapshot was taken before.
   */
  async finishDirect(ticketId: string): Promise<(ChangeSummary & { projectId: string; projectName: string; before: string; after: string }) | undefined> {
    const entry = this.store.ticketEntry(ticketId)
    if (entry?.mode !== 'direct') return undefined
    const record = this.store.get(entry.projectId)
    if (record === undefined || this.treeRoot(record.id) === undefined) return undefined
    const history = this.history(record.id)
    const before = await history.resolve(beforeRef(ticketId))
    if (before === undefined) return undefined
    const after = await history.snapshot(`任务 ${ticketId} 结束后（直接修改原件）`, afterRef(ticketId))
    const summary = await history.diff(before, after)
    return { ...summary, projectId: record.id, projectName: record.name, before, after }
  }

  /** The snapshot history of a project's library tree, newest first. */
  async snapshots(projectId: string, limit = 50): Promise<Snapshot[]> {
    if (this.treeRoot(projectId) === undefined) throw new AdminError('not_found', '项目还没准备好，或找不到这个项目。', 404)
    return this.history(projectId).list(limit)
  }

  /** Changes between two snapshots (or a snapshot and the current tree when `to` is omitted). */
  async snapshotDiff(projectId: string, from: string, to?: string): Promise<ChangeSummary> {
    if (this.treeRoot(projectId) === undefined) throw new AdminError('not_found', '项目还没准备好，或找不到这个项目。', 404)
    const history = this.history(projectId)
    const target = to ?? await history.snapshot('查看差异时的当前状态')
    return history.diff(from, target)
  }

  /**
   * Restore the library tree to a snapshot. Refused while a `direct` ticket may still be writing to it (`isOpen`
   * tells which bound tickets are still running).
   */
  async restoreSnapshot(projectId: string, sha: string, isOpen: (ticketId: string) => boolean): Promise<{ before: string; restored: string }> {
    if (this.treeRoot(projectId) === undefined) throw new AdminError('not_found', '项目还没准备好，或找不到这个项目。', 404)
    const busy = this.directTickets(projectId).filter(isOpen)
    if (busy.length > 0) {
      throw new AdminError('conflict', `任务 ${busy.join('、')} 正在直接修改这个项目，结束后再恢复。`, 409)
    }
    if (this.historyMutating.has(projectId)) {
      throw new AdminError('conflict', '这个项目正在处理快照，请稍后再试。', 409)
    }
    this.historyMutating.add(projectId)
    try {
      return await this.history(projectId).restore(sha)
    } catch (error) {
      throw new AdminError('invalid', describeError(error), 400)
    } finally {
      this.historyMutating.delete(projectId)
    }
  }

  /**
   * 永久删除项目原件的某条历史快照并回收空间，不触碰 `tree/` 里的当前文件。
   * 当有 `direct` 任务正在直接修改该项目或已有快照变更在进行时，返回 409 拒绝。
   */
  async deleteSnapshot(projectId: string, sha: string, isOpen: (ticketId: string) => boolean): Promise<DeleteSnapshotResult> {
    if (this.treeRoot(projectId) === undefined) throw new AdminError('not_found', '项目还没准备好，或找不到这个项目。', 404)
    const busy = this.directTickets(projectId).filter(isOpen)
    if (busy.length > 0) {
      throw new AdminError('conflict', `任务 ${busy.join('、')} 正在直接修改这个项目，结束后再删除快照。`, 409)
    }
    if (this.historyMutating.has(projectId)) {
      throw new AdminError('conflict', '这个项目正在处理快照，请稍后再试。', 409)
    }
    this.historyMutating.add(projectId)
    try {
      return await this.history(projectId).delete(sha)
    } catch (error) {
      const msg = describeError(error)
      if (msg === '找不到这个快照') throw new AdminError('not_found', msg, 404)
      throw new AdminError('invalid', msg, 400)
    } finally {
      this.historyMutating.delete(projectId)
    }
  }

  /**
   * Make a directory on this host a project, or replace an existing project's tree with it (an in-place sync of newer
   * code). The directory must sit under `<root>/.imports/`; it is moved, not copied. The old tree is snapshotted first
   * so a sync can be rolled back from the history.
   */
  async importDirectory(input: { sourceDir: string; name: string; projectId?: string }, isOpen: (ticketId: string) => boolean = () => false): Promise<{ projectId: string; created: boolean; files: number; bytes: number }> {
    const importsRoot = resolvePath(this.root, '.imports')
    const source = resolvePath(input.sourceDir)
    const rel = relative(importsRoot, source)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new AdminError('invalid', `只能导入 ${importsRoot} 下的目录。`, 400)
    }
    if (!existsSync(source) || !lstatSync(source).isDirectory()) throw new AdminError('invalid', '要导入的目录不存在。', 400)
    const name = input.name.trim().slice(0, 120) || '未命名项目'

    let projectId = input.projectId
    let created = false
    if (projectId !== undefined) {
      if (!PROJECT_ID.test(projectId)) throw new AdminError('invalid', '项目编号不合法。', 400)
      const record = this.store.get(projectId)
      if (record === undefined) throw new AdminError('invalid', '找不到这个项目。', 400)
      if (record.status !== 'ready') throw new AdminError('invalid', '项目还在准备中或已失败，不能同步。', 400)
      const busy = this.directTickets(projectId).filter(isOpen)
      if (busy.length > 0) throw new AdminError('conflict', `任务 ${busy.join('、')} 正在直接修改这个项目，结束后再同步。`, 409)
    } else {
      projectId = this.idFactory('p_')
      while (existsSync(join(this.root, projectId)) || this.store.get(projectId) !== undefined) projectId = this.idFactory('p_')
      created = true
    }

    const projectDir = join(this.root, projectId)
    const tree = join(projectDir, 'tree')
    mkdirSync(projectDir, { recursive: true, mode: 0o755 })
    const history = new ProjectHistory(join(projectDir, 'history.git'), tree)
    if (!created && existsSync(tree)) {
      try {
        await history.snapshot('同步本地代码前的状态')
      } catch {
        // The sync still proceeds; only the rollback point is missing.
      }
    }
    const old = `${tree}.old-${Date.now()}`
    if (existsSync(tree)) renameSync(tree, old)
    try {
      renameSync(source, tree)
    } catch (error) {
      if (existsSync(old)) renameSync(old, tree)
      throw new AdminError('internal', `移动目录失败：${describeError(error).slice(0, 200)}`, 500)
    }
    rmSync(old, { recursive: true, force: true })

    const { files, bytes } = countTree(tree)
    try {
      writeFileSync(join(projectDir, PROFILE_FILE), `${JSON.stringify(buildProfile(tree))}\n`)
    } catch {
      // No profile: the detail view simply omits it.
    }
    const now = this.now().toISOString()
    if (created) {
      this.store.insert({
        id: projectId, name, sourceName: 'local-sync', sourceType: 'local', archiveBytes: 0, files, bytes,
        status: 'ready', warnings: [], createdAt: now, updatedAt: now,
      })
    } else {
      this.store.update(projectId, { name, sourceName: 'local-sync', sourceType: 'local', files, bytes, status: 'ready', error: null, warnings: [], updatedAt: now })
    }
    try {
      await history.snapshot(`同步本地代码（${now}）`)
    } catch {
      // History is best effort.
    }
    return { projectId, created, files, bytes }
  }

  /**
   * 从 GitHub 同步仓库到系统项目库（支持新建项目或覆盖/拉取更新已有项目）。
   * 若传入 `token`，仅通过临时 `http.extraheader` 参数传给 `git`，绝不写入磁盘配置或任何日志与报错文案。
   */
  async syncFromGithub(
    input: GithubSyncInput,
    isOpen: (ticketId: string) => boolean = () => false,
  ): Promise<GithubSyncResult> {
    const parsedRepo = normalizeGithubRepo(input.repo)
    const requestedBranch = input.branch?.trim() || undefined
    if (requestedBranch !== undefined && (!GIT_BRANCH_RE.test(requestedBranch) || requestedBranch.startsWith('-') || requestedBranch.includes('..') || requestedBranch.includes('\\'))) {
      throw new AdminError('invalid', '分支名格式不合法。', 400)
    }

    let projectId = input.projectId
    let created = false
    let existingRecord: ProjectRecord | undefined
    if (projectId !== undefined) {
      if (!PROJECT_ID.test(projectId)) throw new AdminError('invalid', '项目编号不合法。', 400)
      existingRecord = this.store.get(projectId)
      if (existingRecord === undefined) throw new AdminError('invalid', '找不到这个项目。', 400)
      if (existingRecord.status !== 'ready') throw new AdminError('invalid', '项目还在准备中或已失败，不能同步。', 400)
      const busy = this.directTickets(projectId).filter(isOpen)
      if (busy.length > 0) throw new AdminError('conflict', `任务 ${busy.join('、')} 正在直接修改这个项目，结束后再同步。`, 409)
    }

    const lockKey = projectId !== undefined ? `id:${projectId}` : `repo:${parsedRepo.slug.toLowerCase()}`
    if (this.syncing.has(lockKey)) {
      throw new AdminError('conflict', '该仓库正在同步中，请稍候完成再试。', 409)
    }
    this.syncing.add(lockKey)

    const token = input.token?.trim() || undefined
    const scrub = (msg: string): string => (token ? msg.split(token).join('***') : msg)
    // 通过 GIT_CONFIG_* 环境变量临时注入请求头与 HTTP/1.1 稳定性参数，绝不在 CLI 参数或磁盘 .git/config 中暴露令牌
    const gitConfigs: Array<[string, string]> = []
    if (token) {
      gitConfigs.push(['http.extraheader', `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`])
    }
    gitConfigs.push(
      ['http.version', 'HTTP/1.1'],
      ['http.lowSpeedLimit', '1000'],
      ['http.lowSpeedTime', '45'],
    )
    const gitConfigEnv: Record<string, string> = {
      GIT_CONFIG_COUNT: String(gitConfigs.length),
    }
    gitConfigs.forEach(([k, v], idx) => {
      gitConfigEnv[`GIT_CONFIG_KEY_${idx}`] = k
      gitConfigEnv[`GIT_CONFIG_VALUE_${idx}`] = v
    })
    const gitEnv: Record<string, string> = {
      GIT_TERMINAL_PROMPT: '0',
      ...(this.proxyEnv?.() ?? {}),
      ...(input.proxy?.trim()
        ? {
            HTTP_PROXY: input.proxy.trim(),
            HTTPS_PROXY: input.proxy.trim(),
            ALL_PROXY: input.proxy.trim(),
            http_proxy: input.proxy.trim(),
            https_proxy: input.proxy.trim(),
            all_proxy: input.proxy.trim(),
          }
        : {}),
      ...gitConfigEnv,
    }

    const translateGitError = (rawErr: string): string => {
      const cleaned = scrub(rawErr).trim()
      if (/Authentication failed|could not read Username|401|403|Permission to .* denied|The requested URL returned error: 40[13]/i.test(cleaned)) {
        return `GitHub 鉴权失败，请检查令牌是否正确且具备读取 ${parsedRepo.slug} 的权限`
      }
      if (/Remote branch .* not found|Repository not found|not found|404/i.test(cleaned)) {
        return `找不到 GitHub 仓库 ${parsedRepo.slug}${requestedBranch ? ` 的分支 ${requestedBranch}` : ''}（若是私有仓请先在「连接中心 → GitHub」配置访问令牌）`
      }
      if (/timed out|Could not resolve host|Failed to connect|Connection reset|EOF/i.test(cleaned)) {
        return `连接 GitHub 超时或网络受阻（${cleaned.slice(0, 120)}），请检查宿主机网络或 GitHub 代理配置`
      }
      return `同步 GitHub 仓库失败：${cleaned.slice(0, 200) || '未知 Git 错误'}`
    }

    const importsRoot = join(this.root, '.imports')
    mkdirSync(importsRoot, { recursive: true, mode: 0o755 })
    let stagingDir: string | undefined

    try {
      const name = (input.name?.trim() || existingRecord?.name || parsedRepo.defaultName).slice(0, 120)

      if (projectId !== undefined) {
        const projectDir = join(this.root, projectId)
        const tree = join(projectDir, 'tree')
        const history = this.history(projectId)
        if (existsSync(tree)) {
          try {
            await history.snapshot(`同步 GitHub (${parsedRepo.slug}) 前的状态`)
          } catch {
            // 快照尽力而为，不阻断拉取更新
          }
        }

        let inPlaceOk = false
        if (existsSync(join(tree, '.git'))) {
          const checkGit = await this.gitRunner(['rev-parse', '--is-inside-work-tree'], { cwd: tree, env: gitEnv, timeoutMs: 15_000 })
          if (checkGit.code === 0) {
            const hasOrigin = await this.gitRunner(['remote', 'get-url', 'origin'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
            if (hasOrigin.code === 0) {
              await this.gitRunner(['remote', 'set-url', 'origin', parsedRepo.cloneUrl], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
            } else {
              await this.gitRunner(['remote', 'add', 'origin', parsedRepo.cloneUrl], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
            }
            const fetchArgs = [
              'fetch', '--prune', '--depth', '1', 'origin',
              ...(requestedBranch ? [`+${requestedBranch}:refs/remotes/origin/${requestedBranch}`] : []),
            ]
            const fetched = await this.gitRunner(fetchArgs, { cwd: tree, env: gitEnv, timeoutMs: 1_200_000 })
            if (fetched.code !== 0) {
              throw new AdminError('bad_gateway', translateGitError(fetched.stderr || fetched.stdout), 502)
            }
            let targetBranch = requestedBranch
            if (!targetBranch) {
              const sym = await this.gitRunner(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
              if (sym.code === 0 && sym.stdout.trim().startsWith('origin/')) {
                targetBranch = sym.stdout.trim().slice('origin/'.length)
              } else {
                const cur = await this.gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
                const curName = cur.stdout.trim()
                targetBranch = curName && curName !== 'HEAD' ? curName : 'main'
              }
            }
            const targetRef = targetBranch ? `refs/remotes/origin/${targetBranch}` : 'FETCH_HEAD'
            let revRes = await this.gitRunner(['rev-parse', '--verify', targetRef], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
            if (revRes.code !== 0 && targetRef !== 'FETCH_HEAD') {
              revRes = await this.gitRunner(['rev-parse', '--verify', 'FETCH_HEAD'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
            }
            const targetSha = revRes.code === 0 ? revRes.stdout.trim() : 'FETCH_HEAD'
            const checkout = await this.gitRunner(['checkout', '-B', targetBranch, targetSha], { cwd: tree, env: gitEnv, timeoutMs: 30_000 })
            if (checkout.code !== 0) {
              throw new AdminError('bad_gateway', translateGitError(checkout.stderr || checkout.stdout), 502)
            }
            await this.gitRunner(['reset', '--hard', targetSha], { cwd: tree, env: gitEnv, timeoutMs: 30_000 })
            await this.gitRunner(['clean', '-fd'], { cwd: tree, env: gitEnv, timeoutMs: 30_000 })
            inPlaceOk = true
          }
        }

        if (!inPlaceOk) {
          stagingDir = join(importsRoot, `gh-${randomBytes(5).toString('hex')}`)
          const cloneArgs = [
            'clone', '--depth', '1', '--single-branch',
            ...(requestedBranch ? ['--branch', requestedBranch] : []),
            '--', parsedRepo.cloneUrl, stagingDir,
          ]
          const cloned = await this.gitRunner(cloneArgs, { cwd: importsRoot, env: gitEnv, timeoutMs: 1_200_000 })
          if (cloned.code !== 0) {
            throw new AdminError('bad_gateway', translateGitError(cloned.stderr || cloned.stdout), 502)
          }
          const limits = this.limits()
          const counts = countTree(stagingDir)
          if (counts.files > limits.maxFiles) {
            throw new AdminError('too_large', `仓库文件数（${counts.files}）超过系统上限 ${limits.maxFiles}。`, 413)
          }
          if (counts.bytes > limits.maxExtractMb * MIB) {
            throw new AdminError('too_large', `仓库大小超过 ${limits.maxExtractMb} MB 上限。`, 413)
          }
          mkdirSync(projectDir, { recursive: true, mode: 0o755 })
          const old = `${tree}.old-${Date.now()}`
          if (existsSync(tree)) renameSync(tree, old)
          try {
            renameSync(stagingDir, tree)
            stagingDir = undefined
          } catch (error) {
            if (existsSync(old)) renameSync(old, tree)
            throw new AdminError('internal', `同步替换项目目录失败：${describeError(error).slice(0, 200)}`, 500)
          }
          rmSync(old, { recursive: true, force: true })
        }

        const revHead = await this.gitRunner(['rev-parse', 'HEAD'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
        const branchHead = await this.gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tree, env: gitEnv, timeoutMs: 10_000 })
        const commit = revHead.stdout.trim()
        const resolvedBranch = (branchHead.code === 0 && branchHead.stdout.trim() && branchHead.stdout.trim() !== 'HEAD')
          ? branchHead.stdout.trim()
          : (requestedBranch || 'main')
        const { files, bytes } = countTree(tree)
        try {
          writeFileSync(join(projectDir, PROFILE_FILE), `${JSON.stringify(buildProfile(tree))}\n`)
        } catch { /* profile 非关键 */ }
        const now = this.now().toISOString()
        this.store.update(projectId, {
          name,
          sourceName: `github:${parsedRepo.slug}`,
          sourceType: 'github',
          githubRepo: parsedRepo.slug,
          githubBranch: resolvedBranch,
          lastSyncedAt: now,
          lastCommit: commit,
          files,
          bytes,
          status: 'ready',
          error: null,
          warnings: [],
          updatedAt: now,
        })
        try {
          await history.snapshot(`同步 GitHub (${parsedRepo.slug}@${resolvedBranch} ${commit.slice(0, 8)})`)
        } catch { /* 快照尽力而为 */ }
        return { projectId, created: false, repo: parsedRepo.slug, branch: resolvedBranch, commit, files, bytes, lastSyncedAt: now }
      }

      // 新建 GitHub 同步项目
      stagingDir = join(importsRoot, `gh-${randomBytes(5).toString('hex')}`)
      const cloneArgs = [
        'clone', '--depth', '1', '--single-branch',
        ...(requestedBranch ? ['--branch', requestedBranch] : []),
        '--', parsedRepo.cloneUrl, stagingDir,
      ]
      const cloned = await this.gitRunner(cloneArgs, { cwd: importsRoot, env: gitEnv, timeoutMs: 1_200_000 })
      if (cloned.code !== 0) {
        throw new AdminError('bad_gateway', translateGitError(cloned.stderr || cloned.stdout), 502)
      }
      const limits = this.limits()
      const { files, bytes } = countTree(stagingDir)
      if (files > limits.maxFiles) {
        throw new AdminError('too_large', `仓库文件数（${files}）超过系统上限 ${limits.maxFiles}。`, 413)
      }
      if (bytes > limits.maxExtractMb * MIB) {
        throw new AdminError('too_large', `仓库大小超过 ${limits.maxExtractMb} MB 上限。`, 413)
      }
      const revHead = await this.gitRunner(['rev-parse', 'HEAD'], { cwd: stagingDir, env: gitEnv, timeoutMs: 10_000 })
      const branchHead = await this.gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: stagingDir, env: gitEnv, timeoutMs: 10_000 })
      const commit = revHead.stdout.trim()
      const resolvedBranch = (branchHead.code === 0 && branchHead.stdout.trim() && branchHead.stdout.trim() !== 'HEAD')
        ? branchHead.stdout.trim()
        : (requestedBranch || 'main')

      projectId = this.idFactory('p_')
      while (existsSync(join(this.root, projectId)) || this.store.get(projectId) !== undefined) {
        projectId = this.idFactory('p_')
      }
      created = true
      const projectDir = join(this.root, projectId)
      const tree = join(projectDir, 'tree')
      mkdirSync(projectDir, { recursive: true, mode: 0o755 })
      try {
        renameSync(stagingDir, tree)
        stagingDir = undefined
      } catch (error) {
        rmSync(projectDir, { recursive: true, force: true })
        throw new AdminError('internal', `写入项目目录失败：${describeError(error).slice(0, 200)}`, 500)
      }
      try {
        writeFileSync(join(projectDir, PROFILE_FILE), `${JSON.stringify(buildProfile(tree))}\n`)
      } catch { /* profile 非关键 */ }
      const now = this.now().toISOString()
      this.store.insert({
        id: projectId,
        name,
        sourceName: `github:${parsedRepo.slug}`,
        sourceType: 'github',
        githubRepo: parsedRepo.slug,
        githubBranch: resolvedBranch,
        lastSyncedAt: now,
        lastCommit: commit,
        archiveBytes: 0,
        files,
        bytes,
        status: 'ready',
        warnings: [],
        createdAt: now,
        updatedAt: now,
      })
      try {
        await this.history(projectId).snapshot(`首次同步 GitHub (${parsedRepo.slug}@${resolvedBranch} ${commit.slice(0, 8)})`)
      } catch { /* 快照尽力而为 */ }
      return { projectId, created, repo: parsedRepo.slug, branch: resolvedBranch, commit, files, bytes, lastSyncedAt: now }
    } finally {
      this.syncing.delete(lockKey)
      if (stagingDir) rmSync(stagingDir, { recursive: true, force: true })
    }
  }

  private history(projectId: string): ProjectHistory {
    return new ProjectHistory(join(this.root, projectId, 'history.git'), join(this.root, projectId, 'tree'))
  }

  /** Whether a ticket's project files are being copied; the ticket view shows the "正在准备项目文件" hint. */
  isPreparing(ticketId: string): boolean {
    return this.preparing.has(ticketId)
  }

  /**
   * Move a finished tree into the workspace for tests and tooling that do not go through the launcher. Production code
   * calls {@link prepareWorkspace}.
   */
  async materializeForTicket(ticketId: string, projectId: string): Promise<string> {
    this.bindTicket(ticketId, projectId)
    await this.prepareWorkspace(ticketId, [])
    return join(this.workspaceRoot, ticketId, 'project')
  }

  /** Exposed for the smoke script: where extracted trees live. */
  projectDir(id: string): string {
    return join(this.root, id)
  }

  /** 读取工单工作区的实时 Git Diff（支持 worktree / copy / direct），并附带行级批注与审查失效检测。 */
  async ticketDiff(ticketId: string): Promise<TicketDiffResponse> {
    const entry = this.store.ticketEntry(ticketId)
    const record = entry ? this.store.get(entry.projectId) : undefined
    const projectDir = record ? this.treeRoot(record.id) : undefined
    const diff = await inspectTicketDiff({
      workspace: join(this.workspaceRoot, ticketId),
      ticketId,
      ...(projectDir ? { projectDir } : {}),
      ...(entry?.mode ? { mode: entry.mode } : {}),
      ...(record ? { projectId: record.id, projectName: record.name } : {}),
    })
    const reviews = this.reviews.listComments(ticketId)
    const stale = this.reviews.checkStale(ticketId, diff.headSha, diff.treeFingerprint)
    return {
      ...diff,
      reviews,
      reviewState: stale.state,
      needsReverify: stale.needsReverify,
      ...(stale.staleReason ? { staleReason: stale.staleReason } : {}),
    }
  }

  /** 按单文件路径按需读取完整 Unified Diff（解除 160KB 全局硬截断）。 */
  async ticketFileDiff(ticketId: string, filePath: string): Promise<TicketFileDiffResponse> {
    const entry = this.store.ticketEntry(ticketId)
    const record = entry ? this.store.get(entry.projectId) : undefined
    const projectDir = record ? this.treeRoot(record.id) : undefined
    return inspectTicketFileDiff({
      workspace: join(this.workspaceRoot, ticketId),
      filePath,
      ...(projectDir ? { projectDir } : {}),
      ...(entry?.mode ? { mode: entry.mode } : {}),
    })
  }

  /** 拉取工单分支关联 GitHub PR 的审查意见与失败 CI 检查。 */
  async fetchTicketPrFeedback(ticketId: string) {
    const entry = this.store.ticketEntry(ticketId)
    const record = entry ? this.store.get(entry.projectId) : undefined
    const projectDir = record ? this.treeRoot(record.id) : undefined
    return fetchWorktreePrFeedback({
      workspace: join(this.workspaceRoot, ticketId),
      ...(projectDir ? { projectDir } : {}),
      ...(entry?.mode ? { mode: entry.mode } : {}),
    })
  }

  /** 为工单的指定文件与行号添加审查批注（自动绑定当前 commit SHA 与工作区内容指纹，支持内联线程回复）。 */
  async addReviewComment(ticketId: string, input: {
    file: string
    line: number
    comment: string
    threadId?: string
    parentId?: string
    side?: 'old' | 'new'
    author?: 'human' | 'agent' | 'pr'
  }): Promise<TicketReviewComment> {
    const diff = await this.ticketDiff(ticketId)
    if (!diff.available) throw new AdminError('invalid', diff.reason ?? '当前工单无法添加代码批注。', 400)
    return this.reviews.addComment({
      ticketId,
      file: input.file,
      line: input.line,
      commitSha: diff.headSha ?? 'HEAD',
      treeFingerprint: diff.treeFingerprint ?? '',
      comment: input.comment,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...(input.side ? { side: input.side } : {}),
      ...(input.author ? { author: input.author } : {}),
    }, this.now())
  }

  resolveReviewComments(ticketId: string, ids?: readonly string[]): number {
    return this.reviews.resolveComments(ticketId, ids)
  }

  reopenReviewComments(ticketId: string, ids: readonly string[]): number {
    return this.reviews.reopenComments(ticketId, ids)
  }

  deleteReviewComment(ticketId: string, commentId: string): boolean {
    return this.reviews.deleteComment(ticketId, commentId)
  }

  updateReviewComment(ticketId: string, commentId: string, comment: string): TicketReviewComment | null {
    return this.reviews.updateComment(ticketId, commentId, comment)
  }

  /** 签核当前版本通过审查（绑定当前 commit SHA + 内容指纹；之后一旦代码再改动会自动触发重新校验）。 */
  async approveReview(ticketId: string, note = ''): Promise<TicketReviewState> {
    const diff = await this.ticketDiff(ticketId)
    if (!diff.available) throw new AdminError('invalid', diff.reason ?? '当前工单无法审查签核。', 400)
    this.reviews.resolveComments(ticketId)
    return this.reviews.recordDecision({
      ticketId,
      reviewedSha: diff.headSha ?? 'HEAD',
      reviewedFingerprint: diff.treeFingerprint ?? '',
      decision: 'approved',
      note,
    }, this.now())
  }

  /** 将当前未解决的审查批注打包为返工指令并标记为需返工，返回给调用方发送给工单执行器。 */
  async requestRework(ticketId: string, extraNote = ''): Promise<{ state: TicketReviewState; prompt: string; openCount: number }> {
    const diff = await this.ticketDiff(ticketId)
    const open = this.reviews.listComments(ticketId).filter(c => c.status === 'open')
    const state = this.reviews.recordDecision({
      ticketId,
      reviewedSha: diff.headSha ?? 'HEAD',
      reviewedFingerprint: diff.treeFingerprint ?? '',
      decision: 'changes_requested',
      note: extraNote || `要求返工（${open.length} 条批注）`,
    }, this.now())
    return { state, prompt: this.reviews.formatReworkPrompt(ticketId, extraNote), openCount: open.length }
  }

  /** 提交工单 worktree 分支改动以备创建 PR 或交接（返回分支名与最新 commit SHA）。 */
  async commitTicketBranch(ticketId: string, message?: string): Promise<{ ok: true; branch: string; headSha: string; committed: boolean } | { ok: false; message: string }> {
    const entry = this.store.ticketEntry(ticketId)
    if (!entry) return { ok: false, message: '这张任务没有绑定项目库。' }
    if (entry.mode !== 'worktree') return { ok: false, message: '只有 worktree 隔离分支模式的任务有独立分支可提交。' }
    return commitWorktreeChanges({ workspace: join(this.workspaceRoot, ticketId), ticketId, ...(message ? { message } : {}) })
  }

  /** 将工单 worktree 分支推送到远端仓库（创建 GitHub PR 前自动调用）。 */
  async pushTicketBranch(ticketId: string, opts: { remote?: string; token?: string } = {}): Promise<{ ok: true; branch: string; remote: string } | { ok: false; message: string }> {
    const entry = this.store.ticketEntry(ticketId)
    if (!entry) return { ok: false, message: '这张任务没有绑定项目库。' }
    if (entry.mode !== 'worktree') return { ok: false, message: '只有 worktree 隔离分支模式的任务支持分支推送。' }
    return pushWorktreeBranch({
      workspace: join(this.workspaceRoot, ticketId),
      ticketId,
      ...(opts.remote ? { remote: opts.remote } : {}),
      ...(opts.token ? { token: opts.token } : {}),
    })
  }

  /** 将 `worktree` 模式工单的隔离分支安全合并回项目库原件（合并前自动快照；若审查后代码发生变化默认拦截要求复审）。 */
  async mergeTicketWorktree(
    ticketId: string,
    isOpen: (id: string) => boolean,
    opts: { force?: boolean } = {},
  ): Promise<{ ok: true; branch: string; mergedCommit: string; snapshot?: string } | { ok: false; message: string; conflicts?: string[]; needsReverify?: boolean }> {
    const entry = this.store.ticketEntry(ticketId)
    if (!entry) throw new AdminError('not_found', '这张任务没有绑定项目库。', 404)
    if (entry.mode !== 'worktree') throw new AdminError('invalid', '只有 worktree 隔离分支模式的任务支持一键合并。', 400)
    const treeDir = this.treeRoot(entry.projectId)
    if (!treeDir) throw new AdminError('not_found', '找不到对应的项目原件目录。', 404)
    const busy = this.directTickets(entry.projectId).filter(isOpen)
    if (busy.length > 0) {
      throw new AdminError('conflict', `任务 ${busy.join('、')} 正在直接修改该项目原件，请待其结束后再合并。`, 409)
    }
    if (!opts.force) {
      const diff = await this.ticketDiff(ticketId)
      if (diff.needsReverify) {
        return {
          ok: false,
          needsReverify: true,
          message: diff.staleReason ?? '审查后代码发生变化，请重新校验审查后再合并。',
        }
      }
    }
    return mergeWorktreeBranch({
      treeDir,
      workspace: join(this.workspaceRoot, ticketId),
      ticketId,
      history: this.history(entry.projectId),
    })
  }
}

const beforeRef = (ticketId: string): string => `refs/superagent/tickets/${ticketId}/before`
const afterRef = (ticketId: string): string => `refs/superagent/tickets/${ticketId}/after`

/** Count regular files and bytes under a tree without following symlinks. */
function countTree(root: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        files += 1
        try { bytes += statSync(full).size } catch { /* vanished */ }
      }
    }
  }
  return { files, bytes }
}
