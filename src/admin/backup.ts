/**
 * State backups: one consistent SQLite snapshot plus the small configuration files, packed into a `.tgz`.
 *
 * `VACUUM INTO` reads the database through the same connection the daemon uses, so the snapshot is consistent while the
 * daemon keeps running; no shutdown is needed. The archive never contains `cli-token` or the per-ticket `pi-config`
 * directories. Archives live in one directory, are mode 0600, and only the newest `keep` are retained.
 */
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** One archive as the console lists it. */
export interface BackupItem {
  name: string
  /** Creation time of the archive, ISO 8601. */
  at: string
  bytes: number
}

export interface CreateBackupOptions {
  stateDir: string
  backupDir: string
  db: DatabaseSync
  /** Time source; injectable for tests. */
  now?: () => Date
  /** How many archives to keep after the new one is written. Default 7. */
  keep?: number
  /**
   * The book library (`<stateDir>/novels`), when the novel engine exists. Each book's `book.json`, `canon/`, `chapters/`
   * and `summaries/` are archived under `novels/<bookId>/`; rollback snapshots and in-progress work files are not.
   */
  novelsDir?: string
}

/** Parts of a book folder that belong in a backup. */
const BOOK_PARTS = ['book.json', 'canon', 'chapters', 'summaries'] as const
const BOOK_ID = /^b_[A-Za-z0-9]{1,32}$/

/** Archive names produced by {@link createBackup}; anything else in the directory is ignored. */
const NAME = /^state-\d{8}-\d{6}\.tgz$/
const DEFAULT_KEEP = 7
/** Only small JSON (and `vault.*`) files belong in a backup; the SQLite snapshot is the bulk. */
const MAX_COPIED_FILE = 1024 * 1024
const ALWAYS = ['options.json', 'settings.json', 'admin.json'] as const

const pad = (value: number): string => String(value).padStart(2, '0')

/** Local-time `YYYYMMDD-HHMMSS`, matching the archive name contract. */
function stamp(value: Date): string {
  return `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}`
    + `-${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}`
}

/** Escape a path for a single-quoted SQLite string literal. */
const sqlString = (value: string): string => `'${value.replace(/'/g, "''")}'`

function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 1_000_000 }, error => {
      if (error) reject(error)
      else resolve()
    })
  })
}

/** Archives in `dir`, newest first. A missing directory is an empty list. */
export function listBackups(dir: string): BackupItem[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const items: BackupItem[] = []
  for (const name of names) {
    if (!NAME.test(name)) continue
    try {
      const info = statSync(join(dir, name))
      if (!info.isFile()) continue
      items.push({ name, at: info.mtime.toISOString(), bytes: info.size })
    } catch {
      // A file that vanished between readdir and stat is not a backup to report.
    }
  }
  return items.sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0)
}

/** Copy the backed-up parts of every book; symbolic links are never followed, and a missing library is skipped. */
function copyBooks(source: string, target: string): void {
  let books: string[]
  try {
    books = readdirSync(source)
  } catch {
    return
  }
  for (const bookId of books) {
    if (!BOOK_ID.test(bookId)) continue
    for (const part of BOOK_PARTS) {
      const from = join(source, bookId, part)
      try {
        const info = lstatSync(from)
        if (info.isSymbolicLink()) continue
        cpSync(from, join(target, bookId, part), {
          recursive: true,
          filter: path => !lstatSync(path).isSymbolicLink(),
        })
      } catch {
        // A part that does not exist yet (a book still drafting) is skipped.
      }
    }
  }
}

/**
 * Write one archive and prune old ones. The SQLite snapshot is made with `VACUUM INTO`; the configuration files are
 * copied only when they exist. Throws when `tar` fails or the snapshot cannot be written.
 */
export async function createBackup(options: CreateBackupOptions): Promise<BackupItem> {
  const now = options.now?.() ?? new Date()
  const keep = Math.max(1, Math.trunc(options.keep ?? DEFAULT_KEEP))
  mkdirSync(options.backupDir, { recursive: true, mode: 0o700 })
  try { chmodSync(options.backupDir, 0o700) } catch { /* Windows and exotic filesystems */ }

  const staging = mkdtempSync(join(tmpdir(), 'sa-backup-'))
  try {
    try { chmodSync(staging, 0o700) } catch { /* best effort */ }

    options.db.exec(`VACUUM INTO ${sqlString(join(staging, 'state.sqlite'))}`)

    const names = new Set<string>(ALWAYS)
    let entries: string[] = []
    try { entries = readdirSync(options.stateDir) } catch { /* no state files yet */ }
    for (const name of entries) {
      if (name.endsWith('.json') || name.startsWith('vault.')) names.add(name)
    }
    // Never archive the CLI token (it is a live credential) or the per-ticket Pi configuration (large and rebuildable).
    names.delete('cli-token')
    for (const name of names) {
      const source = join(options.stateDir, name)
      try {
        const info = statSync(source)
        if (!info.isFile() || info.size > MAX_COPIED_FILE) continue
        const target = join(staging, name)
        copyFileSync(source, target)
        // The vault key and vault must stay private inside the archive as well; copyFile does not promise the mode.
        try { chmodSync(target, 0o600) } catch { /* Windows and exotic filesystems */ }
      } catch {
        // The file is optional.
      }
    }

    if (options.novelsDir !== undefined) copyBooks(options.novelsDir, join(staging, 'novels'))

    const name = `state-${stamp(now)}.tgz`
    const target = join(options.backupDir, name)
    // Windows 下可能装有系统自带的 bsdtar（原生认盘符且不支持 `--force-local`）或 Git/MSYS 的 GNU tar（会把 `C:` 当远程主机并触发 rsh/ssh 超时）。
    // 先探测一次 tar 实现：GNU tar 直接传 `--force-local`，bsdtar 走常规参数。
    if (await isWindowsGnuTar()) {
      await run('tar', ['--force-local', '-czf', target, '-C', staging, '.'])
    } else if (process.platform === 'win32') {
      try {
        await run('tar', ['-czf', target, '-C', staging, '.'])
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/Cannot connect|resolve host|not found|remote|force-local/i.test(msg)) {
          await run('tar', ['--force-local', '-czf', target, '-C', staging, '.'])
        } else {
          throw err
        }
      }
    } else {
      await run('tar', ['-czf', target, '-C', staging, '.'])
    }
    try { chmodSync(target, 0o600) } catch { /* best effort */ }

    for (const old of listBackups(options.backupDir).slice(keep)) {
      try { rmSync(join(options.backupDir, old.name), { force: true }) } catch { /* keep the new backup */ }
    }

    return { name, at: now.toISOString(), bytes: statSync(target).size }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

let winGnuTar: boolean | null = null
async function isWindowsGnuTar(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  if (winGnuTar !== null) return winGnuTar
  try {
    const out = await new Promise<string>((resolvePromise, reject) => {
      execFile('tar', ['--version'], { windowsHide: true, maxBuffer: 256_000, timeout: 5_000 }, (err, stdout, stderr) => {
        if (err) reject(err)
        else resolvePromise(`${stdout ?? ''}\n${stderr ?? ''}`)
      })
    })
    winGnuTar = /GNU tar/i.test(out)
  } catch {
    winGnuTar = false
  }
  return winGnuTar
}

async function runTar(args: string[]): Promise<string> {
  const execOne = (tarArgs: string[]): Promise<string> => new Promise((resolvePromise, reject) => {
    execFile('tar', tarArgs, { windowsHide: true, maxBuffer: 4_000_000 }, (error, stdout) => {
      if (error) reject(error)
      else resolvePromise(String(stdout ?? ''))
    })
  })
  if (await isWindowsGnuTar()) return execOne(['--force-local', ...args])
  if (process.platform !== 'win32') return execOne(args)
  return execOne(args).catch(err => {
    const msg = err instanceof Error ? err.message : String(err)
    if (/Cannot connect|resolve host|not found|remote|force-local/i.test(msg)) {
      return execOne(['--force-local', ...args])
    }
    throw err
  })
}

/** 校验备份文件名并返回磁盘绝对路径；不符合契约或文件不存在返回 undefined。 */
export function resolveBackupPath(backupDir: string, name: string): string | undefined {
  if (!NAME.test(name)) return undefined
  const target = resolve(backupDir, name)
  try {
    const info = lstatSync(target)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    return target
  } catch {
    return undefined
  }
}

/** 删除指定名称的历史备份包。 */
export function deleteBackup(backupDir: string, name: string): boolean {
  const target = resolveBackupPath(backupDir, name)
  if (!target) return false
  rmSync(target, { force: true })
  return true
}

export interface RestoreBackupOptions {
  backupDir: string
  name: string
  stateDir: string
  db?: DatabaseSync
  novelsDir?: string
  now?: () => Date
}

export interface RestoreBackupResult {
  ok: true
  restoredFrom: string
  restoredFiles: string[]
  preRestoreBackup?: string
  requiresRestart: boolean
}

/** 进程启动打开 state.sqlite 之前调用：若存在延迟恢复的 `state.sqlite.restore`，原子替换上线。 */
export function applyPendingRestoreIfAny(stateDir: string): boolean {
  const pending = join(stateDir, 'state.sqlite.restore')
  if (!existsSync(pending)) return false
  const target = join(stateDir, 'state.sqlite')
  for (const suffix of ['-wal', '-shm']) {
    try { rmSync(`${target}${suffix}`, { force: true }) } catch { /* ignore */ }
  }
  copyFileSync(pending, target)
  try { chmodSync(target, 0o600) } catch { /* ignore */ }
  try { rmSync(pending, { force: true }) } catch { /* ignore */ }
  return true
}

/**
 * 从指定备份归档安全恢复状态：
 * 1) 校验文件名与 tar 成员清单（禁止路径穿越、绝对路径、符号链接）；
 * 2) 解压至临时目录并对 `state.sqlite` 做 `PRAGMA integrity_check`；
 * 3) 自动先生成一份恢复前保底备份（若提供 db）；
 * 4) 覆盖配置文件与数据库（若数据库被当前进程占用则写入 `state.sqlite.restore` 供重启时原子切换）。
 */
export async function restoreBackup(options: RestoreBackupOptions): Promise<RestoreBackupResult> {
  const archive = resolveBackupPath(options.backupDir, options.name)
  if (!archive) throw new Error('找不到指定的备份文件。')

  const listing = await runTar(['-tzf', archive])
  const members = listing.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  for (const member of members) {
    const clean = member.replace(/^\.\//, '')
    if (!clean) continue
    if (clean.startsWith('/') || clean.includes('..') || clean.includes('\\') || clean.includes(':')) {
      throw new Error(`备份归档包含非法路径：${member}`)
    }
  }

  const staging = mkdtempSync(join(tmpdir(), 'sa-restore-'))
  try {
    await runTar(['-xzf', archive, '-C', staging])

    const dbCandidate = join(staging, 'state.sqlite')
    if (!existsSync(dbCandidate) || lstatSync(dbCandidate).isSymbolicLink()) {
      throw new Error('备份归档中缺少有效的 state.sqlite 数据库快照。')
    }
    const verifyDb = new DatabaseSync(dbCandidate, { readOnly: true })
    try {
      const check = verifyDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
      if (check?.integrity_check !== 'ok') {
        throw new Error(`备份数据库完整性校验失败：${check?.integrity_check ?? 'unknown'}`)
      }
    } finally {
      verifyDb.close()
    }

    // 恢复前自动生成一份当前状态的保底快照，确保随时可反悔回滚
    let preRestoreBackup: string | undefined
    if (options.db) {
      const safety = await createBackup({
        stateDir: options.stateDir,
        backupDir: options.backupDir,
        db: options.db,
        ...(options.novelsDir ? { novelsDir: options.novelsDir } : {}),
        keep: Math.max(10, DEFAULT_KEEP + 3),
        ...(options.now ? { now: options.now } : {}),
      })
      preRestoreBackup = safety.name
    }

    mkdirSync(options.stateDir, { recursive: true })
    const restoredFiles: string[] = []
    for (const entry of readdirSync(staging)) {
      if (entry === 'cli-token' || entry === 'control.json') continue
      const src = join(staging, entry)
      const info = lstatSync(src)
      if (info.isSymbolicLink()) continue

      if (entry === 'state.sqlite' && info.isFile()) {
        const dest = join(options.stateDir, 'state.sqlite')
        try {
          for (const suffix of ['-wal', '-shm']) {
            try { rmSync(`${dest}${suffix}`, { force: true }) } catch { /* ignore */ }
          }
          copyFileSync(src, dest)
          try { chmodSync(dest, 0o600) } catch { /* ignore */ }
        } catch {
          // Windows 文件句柄占用时落盘为 state.sqlite.restore，重启启动阶段自动切换
          copyFileSync(src, join(options.stateDir, 'state.sqlite.restore'))
        }
        restoredFiles.push('state.sqlite')
        continue
      }

      if (entry === 'novels' && info.isDirectory() && options.novelsDir) {
        mkdirSync(options.novelsDir, { recursive: true })
        copyBooks(src, options.novelsDir)
        restoredFiles.push('novels/')
        continue
      }

      if (info.isFile() && (entry.endsWith('.json') || entry.startsWith('vault.'))) {
        const dest = join(options.stateDir, entry)
        copyFileSync(src, dest)
        try { chmodSync(dest, 0o600) } catch { /* ignore */ }
        restoredFiles.push(entry)
      }
    }

    return {
      ok: true,
      restoredFrom: options.name,
      restoredFiles,
      ...(preRestoreBackup ? { preRestoreBackup } : {}),
      requiresRestart: true,
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

