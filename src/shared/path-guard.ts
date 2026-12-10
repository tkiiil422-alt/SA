/**
 * 宿主机自定义工作目录统一安全校验器与安全目录浏览器。
 *
 * 供 `POST /api/tickets`、`POST /api/workbench/compare`、`GET /api/system/dirs`
 * 以及 SA助手 `platform_query(host_dirs)` / `dispatch_ticket` 共用，防止软链接逃逸与敏感目录挂载。
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import type { HostDirItem, HostDirsResponse } from './api-types.ts'

export type PathGuardErrorCode = 'invalid_path' | 'not_found' | 'not_directory' | 'forbidden' | 'exists'

export interface PathGuardOptions {
  /** SuperAgent 状态目录（若未传则读取 `process.env.SA_STATE_DIR`）。 */
  stateDir?: string
  /** 用户主目录覆盖（默认读取 `process.env.HOME` / `process.env.USERPROFILE` / `os.homedir()`）。 */
  homeDir?: string
  /** 工作区根目录（用于返回浏览预设）。 */
  workspaceRoot?: string
  /** 额外禁止挂载的路径列表。 */
  extraBlocked?: readonly string[]
  /** 额外快捷路径预设。 */
  presets?: Array<{ label: string; path: string }>
}

export type ValidateCustomDirResult =
  | { ok: true; realPath: string }
  | { ok: false; code: PathGuardErrorCode; message: string }

export type ListSafeSubdirsResult =
  | { ok: true; data: HostDirsResponse }
  | { ok: false; code: PathGuardErrorCode; message: string }

export type CreateSafeSubdirResult =
  | { ok: true; created: HostDirItem }
  | { ok: false; code: PathGuardErrorCode; message: string }

const POSIX_SENSITIVE_ROOTS = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
] as const

const SENSITIVE_HOME_RELATIVES = [
  ['.ssh'],
  ['.gnupg'],
  ['.config', 'superagent'],
  ['.aws'],
  ['.kube'],
] as const

const HIDDEN_SENSITIVE_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.git'])

const SENSITIVE_VAULT_FILE_RE = /^vault\.(json|key|enc|db|sqlite|sqlite3|dat|bin|yml|yaml|toml|env)$/i

const MAX_LIST_DIRS = 300

function normalizeCompare(p: string): string {
  const cleaned = process.platform === 'win32' ? p.toLowerCase() : p
  if (cleaned.length > 1 && (cleaned.endsWith('/') || cleaned.endsWith('\\'))) {
    // 保留 Windows 盘根如 `c:\`
    if (!/^[a-z]:\\$/.test(cleaned)) {
      return cleaned.slice(0, -1)
    }
  }
  return cleaned
}

function isSameOrInside(base: string, target: string): boolean {
  const b = normalizeCompare(base)
  const t = normalizeCompare(target)
  if (t === b) return true
  const prefix = b.endsWith(sep) || b.endsWith('/') ? b : `${b}${sep}`
  return t.startsWith(prefix)
}

function isRootPath(p: string): boolean {
  const trimmed = p.trim()
  if (trimmed === '/' || trimmed === '\\') return true
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return true
  const parsed = parse(trimmed)
  return normalizeCompare(parsed.root) === normalizeCompare(trimmed)
}

function toPosixSlash(p: string): string {
  return p.replace(/\\/g, '/')
}

function matchesPosixSensitivePrefix(rawPath: string): string | undefined {
  const slash = toPosixSlash(rawPath.trim()).replace(/\/+$/, '') || '/'
  if (slash === '/') return '/'
  for (const prefix of POSIX_SENSITIVE_ROOTS) {
    if (slash === prefix || slash.startsWith(`${prefix}/`)) {
      return prefix
    }
  }
  return undefined
}

function resolveRealOrAbs(target: string): string {
  const abs = resolve(target)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function resolveHomeDir(opts?: PathGuardOptions): string {
  const raw = opts?.homeDir?.trim() || process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir()
  return resolveRealOrAbs(raw)
}

function checkBlockedPath(
  realPath: string,
  opts: PathGuardOptions | undefined,
  mode: 'mount' | 'browse',
): string | undefined {
  if (isRootPath(realPath)) {
    return '禁止将系统根目录或磁盘根目录作为工作目录。'
  }

  // 防止路径中的冒号破坏 Docker/Podman `--volume src:dst` 语法（Windows 盘符 `C:\` 除外）
  const colonTarget = process.platform === 'win32' ? realPath.slice(2) : realPath
  if (colonTarget.includes(':')) {
    return '目录路径不能包含冒号（:）。'
  }

  const posixHit = matchesPosixSensitivePrefix(realPath)
  if (posixHit) {
    return `禁止访问系统敏感目录（${posixHit}）。`
  }

  // Windows 系统目录保护
  if (process.platform === 'win32') {
    const winDir = process.env.WINDIR || process.env.SystemRoot
    if (winDir && isSameOrInside(resolveRealOrAbs(winDir), realPath)) {
      return '禁止访问 Windows 系统目录。'
    }
  }

  // SA_STATE_DIR 保护：浏览与挂载均禁止进入自身及子目录；挂载模式额外禁止任意祖先父目录（防止连带暴露 state/vault）
  const stateDir = opts?.stateDir?.trim() || process.env.SA_STATE_DIR?.trim()
  if (stateDir) {
    const stateReal = resolveRealOrAbs(stateDir)
    if (isSameOrInside(stateReal, realPath)) {
      return '禁止挂载 SuperAgent 状态目录（SA_STATE_DIR）或其子目录。'
    }
    if (mode === 'mount' && isSameOrInside(realPath, stateReal)) {
      return '禁止挂载包含 SuperAgent 状态目录（SA_STATE_DIR）的上级父目录。'
    }
  }

  // 用户主目录及敏感凭据目录保护
  const home = resolveHomeDir(opts)
  if (mode === 'mount' && normalizeCompare(realPath) === normalizeCompare(home)) {
    return '禁止直接挂载用户主目录（$HOME），请选择其下的具体项目子目录。'
  }
  for (const parts of SENSITIVE_HOME_RELATIVES) {
    const sensitive = resolveRealOrAbs(join(home, ...parts))
    if (isSameOrInside(sensitive, realPath)) {
      return `禁止挂载敏感凭据目录（~/${parts.join('/')}）。`
    }
  }

  // 兜底段匹配：即使调用方使用非默认 HOME，也拦截任意位置下的标准凭据目录名
  const lowerPosix = toPosixSlash(realPath).toLowerCase()
  for (const parts of SENSITIVE_HOME_RELATIVES) {
    const seg = `/${parts.join('/')}`
    if (lowerPosix.endsWith(seg) || lowerPosix.includes(`${seg}/`)) {
      return `禁止挂载敏感凭据目录（${parts.join('/')}）。`
    }
  }

  // 额外禁区
  if (opts?.extraBlocked) {
    for (const blocked of opts.extraBlocked) {
      if (!blocked?.trim()) continue
      const blockedReal = resolveRealOrAbs(blocked)
      if (isSameOrInside(blockedReal, realPath)) {
        return `禁止挂载受保护目录（${blocked}）。`
      }
    }
  }

  // 检查目录本身是否包含 vault.* 敏感密钥库文件
  try {
    const entries = readdirSync(realPath, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && SENSITIVE_VAULT_FILE_RE.test(entry.name)) {
        return `禁止挂载包含敏感密钥库文件（${entry.name}）的目录。`
      }
    }
  } catch {
    // 不可读目录在后续校验或权限不足时自然报错
  }

  return undefined
}

function validateDirInternal(
  inputPath: string,
  opts: PathGuardOptions | undefined,
  mode: 'mount' | 'browse',
): ValidateCustomDirResult {
  const raw = typeof inputPath === 'string' ? inputPath.trim() : ''
  if (!raw || raw.includes('\0')) {
    return { ok: false, code: 'invalid_path', message: '自定义目录路径不能为空或包含非法字符。' }
  }

  if (isRootPath(raw)) {
    return { ok: false, code: 'forbidden', message: '禁止将系统根目录或磁盘根目录作为工作目录。' }
  }

  const rawPosixHit = matchesPosixSensitivePrefix(raw)
  if (rawPosixHit) {
    return { ok: false, code: 'forbidden', message: `禁止访问系统敏感目录（${rawPosixHit}）。` }
  }

  // 若直接指向 vault.* 敏感文件，在 stat 之前即明确拦截
  if (SENSITIVE_VAULT_FILE_RE.test(basename(raw))) {
    return { ok: false, code: 'forbidden', message: '禁止挂载 vault.* 敏感密钥库文件。' }
  }

  const abs = resolve(raw)
  let realPath: string
  try {
    realPath = realpathSync(abs)
  } catch {
    return { ok: false, code: 'not_found', message: `目录不存在或无法访问：${raw}` }
  }

  let st
  try {
    st = statSync(realPath)
  } catch {
    return { ok: false, code: 'not_found', message: `无法读取目录信息：${realPath}` }
  }
  if (!st.isDirectory()) {
    return { ok: false, code: 'not_directory', message: `指定路径不是目录：${realPath}` }
  }

  const blockedReason = checkBlockedPath(realPath, opts, mode)
  if (blockedReason) {
    return { ok: false, code: 'forbidden', message: blockedReason }
  }

  return { ok: true, realPath }
}

/**
 * 校验用户指定的宿主机自定义目录是否允许直接挂载/用作工单工作目录。
 *
 * 先拦截根路径与显式禁区，再用 `fs.realpathSync` 解析真实路径以防止软链接逃逸；
 * 严格禁止挂载 `$HOME` 本身以及 `SA_STATE_DIR` 的任意祖先或后代目录。
 */
export function validateCustomDir(inputPath: string, opts?: PathGuardOptions): ValidateCustomDirResult {
  return validateDirInternal(inputPath, opts, 'mount')
}

/**
 * 安全浏览指定宿主机目录下的直接子目录列表（用于工作台目录选择器与 SA助手目录查询）。
 *
 * 允许在默认 `$HOME` 或安全的父目录中向下浏览子目录，但禁止浏览进入 `SA_STATE_DIR`、`.ssh` 等禁区，
 * 并通过 `canSelect` / `browseOnlyReason` 标注目录是否允许直接选中挂载。
 */
export function listSafeSubdirs(inputPath?: string, opts?: PathGuardOptions): ListSafeSubdirsResult {
  const home = resolveHomeDir(opts)
  const workspaceRoot = resolveRealOrAbs(
    opts?.workspaceRoot?.trim()
    || process.env.SA_WORKSPACE_ROOT?.trim()
    || join(home, 'superagent-workspaces'),
  )
  const targetRaw = inputPath?.trim() ? inputPath.trim() : home

  const checked = validateDirInternal(targetRaw, opts, 'browse')
  if (!checked.ok) {
    return checked
  }

  const current = checked.realPath
  const mountCheck = validateDirInternal(current, opts, 'mount')
  const rawParent = dirname(current)
  const parent = normalizeCompare(rawParent) !== normalizeCompare(current) && validateDirInternal(rawParent, opts, 'browse').ok
    ? rawParent
    : null

  const items: HostDirItem[] = []
  try {
    const entries = readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      if (HIDDEN_SENSITIVE_NAMES.has(entry.name)) continue
      const candidate = join(current, entry.name)
      let realSub: string
      try {
        realSub = realpathSync(candidate)
        if (!statSync(realSub).isDirectory()) continue
      } catch {
        continue
      }
      // 对软链接及子目录执行浏览级安全校验，严禁将禁区或状态目录暴露进浏览列表
      if (!validateDirInternal(realSub, opts, 'browse').ok) continue
      const selectable = validateDirInternal(realSub, opts, 'mount').ok
      items.push({
        name: entry.name,
        path: realSub,
        hasGit: existsSync(join(realSub, '.git')),
        canSelect: selectable,
      })
      if (items.length >= MAX_LIST_DIRS) break
    }
  } catch {
    return { ok: false, code: 'forbidden', message: `没有权限读取目录内容：${current}` }
  }

  items.sort((a, b) => a.name.localeCompare(b.name))

  const rawPresets: Array<{ label: string; path: string }> = [
    { label: '主目录', path: home },
    { label: '工作区根目录', path: workspaceRoot },
    ...(opts?.presets ?? []),
  ]
  const presets: Array<{ label: string; path: string }> = []
  const seenPreset = new Set<string>()
  for (const p of rawPresets) {
    const v = validateDirInternal(p.path, opts, 'browse')
    if (!v.ok) continue
    const key = normalizeCompare(v.realPath)
    if (seenPreset.has(key)) continue
    seenPreset.add(key)
    presets.push({ label: p.label, path: v.realPath })
  }

  return {
    ok: true,
    data: {
      current,
      parent,
      home,
      workspaceRoot,
      canSelect: mountCheck.ok,
      ...(!mountCheck.ok ? { browseOnlyReason: `${mountCheck.message}（仅可向下浏览子目录）` } : {}),
      items,
      presets,
    },
  }
}

const INVALID_DIR_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/

/**
 * 在已校验的安全父目录下新建一层子目录（供工作台与 SA 助手自定义目录选择器使用）。
 *
 * - 父目录允许处于浏览态（如 `$HOME` 或工作区根目录），但严禁越权进入系统敏感区或 `SA_STATE_DIR`；
 * - 目录名严格限定为单级合法名称，拒绝路径穿越、隐藏凭据目录名与同名冲突；
 * - 创建前预检目标路径的挂载安全性，确保新建目录可直接被选作自定义工作目录。
 */
export function createSafeSubdir(
  parentPath: string,
  dirName: string,
  opts?: PathGuardOptions,
): CreateSafeSubdirResult {
  const cleanName = typeof dirName === 'string' ? dirName.trim() : ''
  if (!cleanName || cleanName.length > 120) {
    return { ok: false, code: 'invalid_path', message: '目录名不能为空，且不能超过 120 个字符。' }
  }
  if (cleanName === '.' || cleanName === '..' || INVALID_DIR_NAME_RE.test(cleanName)) {
    return { ok: false, code: 'invalid_path', message: '目录名只能填写单级名称，不能包含 / \\ : * ? " < > | 或控制字符。' }
  }
  if (HIDDEN_SENSITIVE_NAMES.has(cleanName.toLowerCase()) || SENSITIVE_VAULT_FILE_RE.test(cleanName)) {
    return { ok: false, code: 'forbidden', message: `禁止使用受保护的目录名（${cleanName}）。` }
  }

  const parentCheck = validateDirInternal(parentPath, opts, 'browse')
  if (!parentCheck.ok) {
    return parentCheck
  }

  const candidate = join(parentCheck.realPath, cleanName)
  const blocked = checkBlockedPath(candidate, opts, 'mount')
  if (blocked) {
    return { ok: false, code: 'forbidden', message: blocked }
  }

  if (existsSync(candidate)) {
    try {
      const st = statSync(candidate)
      return {
        ok: false,
        code: 'exists',
        message: st.isDirectory() ? `目录「${cleanName}」已存在，请直接进入或换一个名称。` : `同名文件「${cleanName}」已存在，无法创建目录。`,
      }
    } catch {
      return { ok: false, code: 'exists', message: `目标路径「${cleanName}」已存在。` }
    }
  }

  try {
    mkdirSync(candidate, { recursive: false })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EEXIST') {
      return { ok: false, code: 'exists', message: `目录「${cleanName}」已存在。` }
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return { ok: false, code: 'forbidden', message: `没有权限在「${parentCheck.realPath}」下创建目录。` }
    }
    return { ok: false, code: 'invalid_path', message: `创建目录失败：${error instanceof Error ? error.message : String(error)}` }
  }

  const verified = validateCustomDir(candidate, opts)
  if (!verified.ok) {
    return verified
  }
  return {
    ok: true,
    created: {
      name: cleanName,
      path: verified.realPath,
      hasGit: false,
      canSelect: true,
    },
  }
}
