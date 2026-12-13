/**
 * 为 Pi Worker 生成 `mcp.json` 配置（含容器化路径映射与安全端口收集）。
 *
 * 背景：
 * 控制台 `options.json` 里配置的外部 stdio MCP（例如 `zword-mcp`）通常填写宿主机路径
 * （如 `/home/ghost/.local/bin/zword-mcp`、`--store /home/ghost/zword/store`）。
 * 当 Pi 运行在 rootless Podman 容器（`deploy/pi-container.sh`）中时，容器内不存在宿主机
 * `$HOME`，仅挂载了：
 * - `SA_TOOLS_ROOT`（默认 `~/superagent-tools`）-> `/opt/sa`
 * - `SA_CACHE_ROOT`（默认 `~/superagent-cache`）-> `/cache`
 * - `<workspaceRoot>/<ticketId>` -> `/workspace`
 * - `<stateDir>/pi-config/<ticketId>` -> `/pi-config`
 *
 * 本模块负责在生成 `<pi-config>/<ticketId>/mcp.json` 时：
 * 1. 自动解析宿主机路径及其软链接，将其精准映射为容器内对应挂载路径；
 * 2. 当 stdio `command` 为宿主机绝对路径且不在挂载根内时，自动按容器 `SA_PATH` 顺序在
 *    `$TOOLS_ROOT` 下查找同名二进制并映射为 `/opt/sa/...`；
 * 3. 针对 `zword-mcp` 自动追加 `--import-root /workspace`（仅在操作者已启用 `--import-root` 时）
 *    并给予长耗时分析超时，避免反编译大二进制被 Pi 默认 60 秒超时截断；
 * 4. 收集需要通过 pasta `-T` 转发的外部本机 loopback HTTP/SSE MCP 端口（避开敏感端口）。
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, posix as posixPath } from 'node:path'
import type { Options } from '../admin/options.ts'

/** 与 `deploy/pi-container.sh` 中 `SA_PATH` 保持一致的共享工具可执行子目录顺序。 */
const SHARED_BIN_SUBDIRS = [
  'bin',
  'npm/bin',
  'pnpm',
  'go/bin',
  'pyuser/bin',
  'cargo/bin',
  'bun/bin',
  'deno/bin',
  'gem/bin',
  'composer/vendor/bin',
] as const

/** 容器内固定挂载根前缀（命中这些前缀的路径视为已是容器路径，不再二次改写）。 */
const CONTAINER_MOUNT_PREFIXES = ['/opt/sa', '/cache', '/workspace', '/pi-config'] as const

/** Pi 1.9.0 默认单个 MCP 调用超时（秒）。 */
const PI_DEFAULT_MCP_TIMEOUT_SEC = 60
/** 逆向/重分析类 stdio MCP（如 zword-mcp）的最低调用超时（秒）。 */
const LONG_ANALYSIS_MCP_TIMEOUT_SEC = 900

export interface PiMcpFsOps {
  existsSync: (path: string) => boolean
  realpathSync: (path: string) => string
  readdirSync: (path: string) => string[]
}

const DEFAULT_FS_OPS: PiMcpFsOps = {
  existsSync: p => existsSync(p),
  realpathSync: p => realpathSync(p),
  readdirSync: p => readdirSync(p),
}

export interface PiMcpBuildOptions {
  /** 来自 options.mcp 的配置 */
  mcp: Options['mcp']
  /** 内置 superagent worker MCP 地址 */
  superagentUrl: string
  /** 内置 superagent worker MCP 超时（秒） */
  superagentTimeoutSec: number
  /** 当前 Pi 是否运行在 Podman 容器（pi-container.sh）中 */
  inContainer: boolean
  /** 宿主机共享工具根目录（对应容器 /opt/sa） */
  toolsRoot: string
  /** 宿主机共享缓存根目录（对应容器 /cache） */
  cacheRoot: string
  /** 当前工单的宿主机工作区目录（对应容器 /workspace） */
  workspaceDir?: string
  /** 当前工单的宿主机 pi-config 目录（对应容器 /pi-config） */
  piConfigDir?: string
  /** 宿主机用户主目录，用于展开 `~/` 与判断是否宿主机私有路径 */
  homeDir?: string
  /** 容器是否启用共享工具/缓存挂载（对应 `SA_DEV_SHARED !== '0'`），默认 true */
  devShared?: boolean
  /** 需要排除转发的敏感 loopback 端口（例如后台管理端口、代理控制端口） */
  blockedLoopbackPorts?: number[]
  /** 可选文件系统钩子（供单元测试注入虚拟/跨平台路径环境） */
  fsOps?: Partial<PiMcpFsOps>
}

export interface PiMcpBuildResult {
  /** 最终写入 `<pi-config>/<ticketId>/mcp.json` 的配置对象 */
  config: { mcpServers: Record<string, Record<string, unknown>> }
  /** 容器内外部 HTTP/SSE MCP 依赖的宿主机 loopback 端口（供 pasta `-T` 转发） */
  forwardLoopbackPorts: number[]
  /** 需要记录到守护进程日志的提示/告警（如宿主机路径未能映射到容器内） */
  warnings: string[]
}

interface MountEntry {
  hostPrefix: string
  containerPrefix: string
}

/** 统一路径分隔符为正斜杠并去掉多余尾部斜杠（保留根 `/`）。 */
function normalizeSlash(input: string): string {
  const replaced = input.replace(/\\/g, '/')
  if (replaced === '/') return '/'
  return replaced.replace(/\/+$/, '')
}

/** 判断路径是否 POSIX 绝对路径或 Windows 盘符绝对路径。 */
function isAnyAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
}

/** 判断路径是否位于给定前缀目录之下（含完全相等），大小写敏感（Linux 语义）。 */
function matchPrefix(candidate: string, prefix: string): { matched: true; rel: string } | { matched: false } {
  const normCand = normalizeSlash(candidate)
  const normPref = normalizeSlash(prefix)
  if (!normPref) return { matched: false }
  if (normCand === normPref) return { matched: true, rel: '' }
  const withSlash = normPref === '/' ? '/' : `${normPref}/`
  if (normCand.startsWith(withSlash)) {
    return { matched: true, rel: normCand.slice(withSlash.length) }
  }
  return { matched: false }
}

/**
 * 解析真实路径（支持软链接）；若叶节点尚不存在，则逐级向上找到最近的已存在祖先做 realpath，
 * 再把剩余子路径拼接回去，从而准确映射如 `/home/ghost/zword/samples/new-dir` 这类穿过软链接的路径。
 */
function resolveRealPathBestEffort(rawPath: string, fs: PiMcpFsOps): string {
  const normalized = normalizeSlash(rawPath)
  try {
    return normalizeSlash(fs.realpathSync(rawPath))
  } catch {
    // 尝试逐级向上解析已存在的父目录
  }
  const trailing: string[] = []
  let cursor = rawPath
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = dirname(cursor)
    if (!parent || parent === cursor) break
    trailing.unshift(basename(cursor))
    cursor = parent
    try {
      const resolvedParent = normalizeSlash(fs.realpathSync(cursor))
      return trailing.length > 0
        ? normalizeSlash(`${resolvedParent}/${trailing.join('/')}`)
        : resolvedParent
    } catch {
      // 继续向上找
    }
  }
  return normalized
}

/** 构建宿主机前缀 -> 容器前缀映射表（包含原路径与 realpath 两种形式，按长度降序优先匹配最具体挂载）。 */
function buildMounts(options: PiMcpBuildOptions, fs: PiMcpFsOps): MountEntry[] {
  const rawPairs: Array<{ host: string; container: string }> = []
  if (options.devShared !== false) {
    if (options.toolsRoot) rawPairs.push({ host: options.toolsRoot, container: '/opt/sa' })
    if (options.cacheRoot) rawPairs.push({ host: options.cacheRoot, container: '/cache' })
  }
  if (options.workspaceDir) rawPairs.push({ host: options.workspaceDir, container: '/workspace' })
  if (options.piConfigDir) rawPairs.push({ host: options.piConfigDir, container: '/pi-config' })

  const dedup = new Map<string, string>()
  for (const { host, container } of rawPairs) {
    const normHost = normalizeSlash(host)
    if (normHost) dedup.set(normHost, container)
    const realHost = resolveRealPathBestEffort(host, fs)
    if (realHost) dedup.set(realHost, container)
  }

  return [...dedup.entries()]
    .map(([hostPrefix, containerPrefix]) => ({ hostPrefix, containerPrefix }))
    .sort((a, b) => b.hostPrefix.length - a.hostPrefix.length)
}

/** 展开 `~` / `~/...` 为宿主机主目录路径。 */
function expandHome(raw: string, homeDir?: string): string {
  if (!homeDir) return raw
  if (raw === '~') return homeDir
  if (raw.startsWith('~/')) return `${normalizeSlash(homeDir)}/${raw.slice(2)}`
  return raw
}

/** 将单个宿主机路径映射到容器路径；已是容器挂载路径则原样返回，未命中挂载表则返回 undefined。 */
function mapHostPathToContainer(
  rawPath: string,
  mounts: MountEntry[],
  homeDir: string | undefined,
  fs: PiMcpFsOps,
): string | undefined {
  const expanded = expandHome(rawPath, homeDir)
  if (!isAnyAbsolute(expanded)) return undefined
  const normExpanded = normalizeSlash(expanded)

  // 已是容器挂载根路径时直接保持不变
  for (const cPrefix of CONTAINER_MOUNT_PREFIXES) {
    if (matchPrefix(normExpanded, cPrefix).matched) return normExpanded
  }

  // 先尝试按规范化后的原路径匹配，再按 realpath（穿透软链）匹配
  const candidates = [normExpanded]
  const real = resolveRealPathBestEffort(expanded, fs)
  if (real !== normExpanded) candidates.push(real)

  for (const cand of candidates) {
    for (const mount of mounts) {
      const hit = matchPrefix(cand, mount.hostPrefix)
      if (hit.matched) {
        return hit.rel ? posixPath.join(mount.containerPrefix, hit.rel) : mount.containerPrefix
      }
    }
  }
  return undefined
}

/** 在宿主机 `toolsRoot` 的各共享可执行目录中按名查找容器内可用的二进制路径（`/opt/sa/...`）。 */
function findInSharedToolsBin(cmdName: string, toolsRoot: string, fs: PiMcpFsOps): string | undefined {
  if (!cmdName || cmdName.includes('/') || cmdName.includes('\\')) return undefined
  const normRoot = normalizeSlash(toolsRoot)
  if (!normRoot) return undefined

  for (const sub of SHARED_BIN_SUBDIRS) {
    const hostCand = `${normRoot}/${sub}/${cmdName}`
    if (fs.existsSync(hostCand)) {
      return posixPath.join('/opt/sa', sub, cmdName)
    }
  }

  // 同步支持 `pi-container.sh` 扫描的 `sdks/*/bin`
  const sdksDir = `${normRoot}/sdks`
  try {
    if (fs.existsSync(sdksDir)) {
      for (const entry of fs.readdirSync(sdksDir)) {
        const hostCand = `${sdksDir}/${entry}/bin/${cmdName}`
        if (fs.existsSync(hostCand)) {
          return posixPath.join('/opt/sa/sdks', entry, 'bin', cmdName)
        }
      }
    }
  } catch {
    // 忽略 sdks 目录不可读异常
  }
  return undefined
}

/** 判断是否 `zword-mcp` 逆向分析服务（兼容路径形式与命令名形式）。 */
function isZwordMcpCommand(command: string): boolean {
  const name = posixPath.basename(normalizeSlash(command)).toLowerCase()
  return name === 'zword-mcp' || name === 'zword-mcp.exe'
}

/**
 * 为容器内的 `zword-mcp` 自动追加 `--import-root /workspace`（仅在操作者已显式配置 `--import-root` 且尚未包含 `/workspace` 时），
 * 使 Pi 可以直接分析下载或生成在当前工单 `/workspace` 中的二进制样本，同时不突破容器隔离边界。
 */
function appendWorkspaceImportRootIfNeeded(args: string[]): string[] {
  let hasImportRoot = false
  let hasWorkspaceRoot = false
  for (let i = 0; i < args.length; i += 1) {
    const cur = args[i] ?? ''
    if (cur === '--import-root') {
      hasImportRoot = true
      const next = normalizeSlash(args[i + 1] ?? '')
      if (next === '/workspace') hasWorkspaceRoot = true
    } else if (cur.startsWith('--import-root=')) {
      hasImportRoot = true
      const val = normalizeSlash(cur.slice('--import-root='.length))
      if (val === '/workspace') hasWorkspaceRoot = true
    }
  }
  if (hasImportRoot && !hasWorkspaceRoot) {
    return [...args, '--import-root', '/workspace']
  }
  return args
}

/** 计算写入 Pi `mcp.json` 的超时秒数：保留不低于 Pi 默认 60s，并对 `zword-mcp` 放宽至至少 900s。 */
function computePiMcpTimeoutSec(timeoutMs: number | undefined, isLongAnalysis: boolean): number {
  const fromConfig = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.ceil(timeoutMs / 1000)
    : PI_DEFAULT_MCP_TIMEOUT_SEC
  const floorSec = isLongAnalysis ? LONG_ANALYSIS_MCP_TIMEOUT_SEC : PI_DEFAULT_MCP_TIMEOUT_SEC
  return Math.max(floorSec, fromConfig)
}

/**
 * 检查 HTTP/SSE MCP 地址是否指向宿主机 loopback（127.0.0.1 / localhost / [::1]）：
 * 若在容器内运行，规范化为 `127.0.0.1`（避免容器内 `::1` 不走 pasta IPv4 `-T` 转发）并返回需要转发的端口。
 */
function normalizeContainerHttpUrl(
  rawUrl: string,
  blockedPorts: Set<number>,
): { url: string; loopbackPort?: number; blockedReason?: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { url: rawUrl }
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (!isLoopback) return { url: rawUrl }

  const portNum = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
    return { url: rawUrl, blockedReason: `端口 ${portNum} 不在允许转发范围（1024-65535）` }
  }
  if (blockedPorts.has(portNum)) {
    return { url: rawUrl, blockedReason: `端口 ${portNum} 为受保护的宿主机控制端口，禁止转发至容器` }
  }
  parsed.hostname = '127.0.0.1'
  return { url: parsed.toString(), loopbackPort: portNum }
}

/**
 * 生成 Pi Worker 使用的 `mcp.json` 配置对象、需转发的本机 MCP 端口列表及告警列表。
 */
export function buildPiMcpConfig(options: PiMcpBuildOptions): PiMcpBuildResult {
  const fs: PiMcpFsOps = {
    existsSync: options.fsOps?.existsSync ?? DEFAULT_FS_OPS.existsSync,
    realpathSync: options.fsOps?.realpathSync ?? DEFAULT_FS_OPS.realpathSync,
    readdirSync: options.fsOps?.readdirSync ?? DEFAULT_FS_OPS.readdirSync,
  }
  const mounts = options.inContainer ? buildMounts(options, fs) : []
  const blockedPorts = new Set<number>(options.blockedLoopbackPorts ?? [])
  const forwardPorts = new Set<number>()
  const warnings: string[] = []
  const extraPiMcps: Record<string, Record<string, unknown>> = {}

  if (options.mcp.enabled) {
    for (const srv of options.mcp.servers) {
      if (!srv.enabled || srv.id === 'superagent' || !(srv.tools ?? []).includes('pi')) continue

      if (srv.transport === 'stdio') {
        let mappedCommand = srv.command
        let mappedArgs = [...srv.args]
        const mappedEnv: Record<string, string> = {}

        if (options.inContainer) {
          const expandedCmd = expandHome(srv.command, options.homeDir)
          const directCmd = mapHostPathToContainer(srv.command, mounts, options.homeDir, fs)
          if (directCmd) {
            mappedCommand = directCmd
          } else if (isAnyAbsolute(expandedCmd) && options.devShared !== false) {
            const cmdName = posixPath.basename(normalizeSlash(expandedCmd))
            const sharedCmd = findInSharedToolsBin(cmdName, options.toolsRoot, fs)
            if (sharedCmd) {
              mappedCommand = sharedCmd
            } else if (options.homeDir && matchPrefix(expandedCmd, options.homeDir).matched) {
              warnings.push(
                `外部 MCP「${srv.id}」的命令路径 ${srv.command} 位于宿主机主目录且未在共享工具目录 ${options.toolsRoot} 中找到同名可执行文件，容器内 Pi 可能无法启动它；请将该二进制放到 ${options.toolsRoot}/bin/${cmdName}。`,
              )
            }
          }

          mappedArgs = srv.args.map(arg => {
            // 支持 `--flag=/host/path` 或 `--flag=~/path`
            const eqIdx = arg.indexOf('=')
            if (eqIdx > 0 && arg.startsWith('-')) {
              const flag = arg.slice(0, eqIdx)
              const val = arg.slice(eqIdx + 1)
              const mappedVal = mapHostPathToContainer(val, mounts, options.homeDir, fs)
              if (mappedVal !== undefined) return `${flag}=${mappedVal}`
              const expandedVal = expandHome(val, options.homeDir)
              if (options.homeDir && isAnyAbsolute(expandedVal) && matchPrefix(expandedVal, options.homeDir).matched) {
                warnings.push(
                  `外部 MCP「${srv.id}」的参数 ${arg} 指向宿主机主目录且未映射到容器挂载目录（/opt/sa、/cache、/workspace），容器内可能无法访问。`,
                )
              }
              return arg
            }
            const directArg = mapHostPathToContainer(arg, mounts, options.homeDir, fs)
            if (directArg !== undefined) return directArg
            const expandedArg = expandHome(arg, options.homeDir)
            if (options.homeDir && isAnyAbsolute(expandedArg) && matchPrefix(expandedArg, options.homeDir).matched) {
              warnings.push(
                `外部 MCP「${srv.id}」的参数 ${arg} 指向宿主机主目录且未映射到容器挂载目录（/opt/sa、/cache、/workspace），容器内可能无法访问。`,
              )
            }
            return arg
          })

          if (isZwordMcpCommand(mappedCommand)) {
            mappedArgs = appendWorkspaceImportRootIfNeeded(mappedArgs)
          }

          for (const [k, v] of Object.entries(srv.env ?? {})) {
            const mappedVal = mapHostPathToContainer(v, mounts, options.homeDir, fs)
            mappedEnv[k] = mappedVal ?? v
          }
        } else {
          Object.assign(mappedEnv, srv.env ?? {})
        }

        const timeoutSec = computePiMcpTimeoutSec(srv.timeoutMs, isZwordMcpCommand(mappedCommand))
        extraPiMcps[srv.id] = {
          command: mappedCommand,
          args: mappedArgs,
          ...(Object.keys(mappedEnv).length > 0 ? { env: mappedEnv } : {}),
          ...(srv.name?.trim() ? { description: srv.name.trim() } : {}),
          timeout: timeoutSec,
        }
      } else {
        let targetUrl = srv.url
        if (options.inContainer && targetUrl) {
          const checked = normalizeContainerHttpUrl(targetUrl, blockedPorts)
          targetUrl = checked.url
          if (checked.loopbackPort !== undefined) {
            forwardPorts.add(checked.loopbackPort)
          } else if (checked.blockedReason) {
            warnings.push(`外部 MCP「${srv.id}」(${srv.url}) 未向容器转发：${checked.blockedReason}。`)
          }
        }
        const timeoutSec = computePiMcpTimeoutSec(srv.timeoutMs, false)
        extraPiMcps[srv.id] = {
          // Pi 1.9.0 schema 对 HTTP 仅接受 `http` | `streamable-http`，SSE 省略 type 交由客户端兼容处理
          ...(srv.transport === 'http' ? { type: 'http' } : {}),
          url: targetUrl,
          ...(Object.keys(srv.headers ?? {}).length > 0 ? { headers: { ...srv.headers } } : {}),
          ...(srv.name?.trim() ? { description: srv.name.trim() } : {}),
          timeout: timeoutSec,
        }
      }
    }
  }

  return {
    config: {
      mcpServers: {
        ...extraPiMcps,
        // `sa_report` 内部可能执行长耗时目标验收命令，默认保留 3600 秒并随 goal.commandTimeoutSec 动态放大
        superagent: {
          url: options.superagentUrl,
          headers: { Authorization: 'Bearer ${SA_TICKET_TOKEN}' },
          exposure: 'direct',
          timeout: options.superagentTimeoutSec,
        },
      },
    },
    forwardLoopbackPorts: [...forwardPorts].sort((a, b) => a - b),
    warnings,
  }
}

/** 便于调试与外部校验：从 runtime 环境解析宿主机工具根目录（与 `pi-container.sh` 口径一致）。 */
export function resolveHostToolsRoot(launcherEnv: Record<string, string> | undefined, homeDir: string): string {
  return launcherEnv?.SA_TOOLS_ROOT ?? process.env.SA_TOOLS_ROOT ?? join(homeDir, 'superagent-tools')
}

/** 便于调试与外部校验：从 runtime 环境解析宿主机缓存根目录（与 `pi-container.sh` 口径一致）。 */
export function resolveHostCacheRoot(launcherEnv: Record<string, string> | undefined, homeDir: string): string {
  return launcherEnv?.SA_CACHE_ROOT ?? process.env.SA_CACHE_ROOT ?? join(homeDir, 'superagent-cache')
}
