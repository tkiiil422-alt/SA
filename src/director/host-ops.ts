/**
 * SA助手（Director）的宿主机管理服务：
 * - 只读巡检（主机资源、磁盘/目录占用、Podman 容器与镜像、systemd 服务状态、服务日志、非敏感文件浏览与读取）
 * - 受 L3 二次确认保护的宿主机运维动作（执行 shell 命令、服务启停重启、Podman 容器/镜像清理）
 *
 * 所有命令输出与文件内容均经密钥脱敏、长度截断，敏感凭据文件路径默认拒绝读取。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  buildProxyEnv,
  controlMihomoProxy,
  createProxyFetch,
  DEFAULT_PROXY_SETTINGS,
  probeMihomoProxy,
  scrubProxyUrl,
  type ProxyProbeResult,
  type ProxySettings,
} from '../net/proxy-fetch.ts'
import { buildSharedHostDevEnv } from '../executor/dev-env.ts'
import { containsSentinelSurrogate, type SentinelProxyService } from '../security/sentinel-proxy.ts'

export interface HostCmdResult {
  code: number
  out: string
  timedOut?: boolean
}

export type HostCmdRunner = (
  file: string,
  args: string[],
  opts: { timeoutMs: number; cwd?: string; env?: Record<string, string> },
) => Promise<HostCmdResult>

const MAX_CMD_OUT_BYTES = 64 * 1024
const MAX_READ_BYTES = 128 * 1024
const UNIT_RE = /^[A-Za-z0-9@._-]{1,120}$/
const PODMAN_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,160}$/

export const defaultHostRunner: HostCmdRunner = (file, args, { timeoutMs, cwd, env }) => new Promise(resolvePromise => {
  let out = ''
  let settled = false
  let timedOut = false
  const finish = (res: HostCmdResult): void => {
    if (!settled) {
      settled = true
      resolvePromise(res)
    }
  }
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(file, args, {
      ...(cwd ? { cwd } : {}),
      ...(env ? { env: { ...process.env, ...env } } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    finish({ code: 127, out: error instanceof Error ? error.message : String(error) })
    return
  }
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 2000).unref?.()
  }, timeoutMs)
  const feed = (chunk: Buffer): void => {
    if (out.length < MAX_CMD_OUT_BYTES) {
      out += chunk.toString('utf8')
    }
  }
  child.stdout?.on('data', feed)
  child.stderr?.on('data', feed)
  child.on('error', err => {
    clearTimeout(timer)
    finish({ code: 127, out: `${out}${err.message}` })
  })
  child.on('close', code => {
    clearTimeout(timer)
    finish({ code: code ?? (timedOut ? 124 : 1), out, ...(timedOut ? { timedOut: true } : {}) })
  })
})

const SENSITIVE_BASENAMES = new Set([
  'vault.key',
  'vault.json',
  'admin.json',
  'cli-token',
  'shadow',
  'gshadow',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.env',
  '.env.local',
  '.env.production',
])

/** 拒绝直接读取常见密钥/口令文件，避免通过只读文件工具泄露明文凭据。 */
export function isSensitiveHostPath(targetPath: string): boolean {
  const norm = targetPath.replace(/\\/g, '/').toLowerCase()
  const base = basename(norm)
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (/\.(pem|key|p12|pfx|jks)$/.test(base)) return true
  if (norm.includes('/.config/superagent/env') || norm.endsWith('/superagent/env')) return true
  if (norm.includes('/.ssh/') && !base.endsWith('.pub') && base !== 'config' && base !== 'known_hosts') return true
  if (norm === '/etc/shadow' || norm === '/etc/gshadow') return true
  return false
}

export interface HostOpsOptions {
  homeDir?: string
  stateDir?: string
  workspaceRoot?: string
  projectsRoot?: string
  runner?: HostCmdRunner
  getProxy?: () => ProxySettings | undefined
  sentinel?: Pick<SentinelProxyService, 'forwardRequest'>
}

export class HostOpsService {
  private readonly runner: HostCmdRunner
  private readonly homeDir: string

  constructor(private readonly opts: HostOpsOptions = {}) {
    this.runner = opts.runner ?? defaultHostRunner
    this.homeDir = opts.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? process.cwd()
  }

  private expandPath(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed) return this.homeDir
    if (trimmed === '~') return this.homeDir
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(this.homeDir, trimmed.slice(2))
    return resolve(trimmed)
  }

  /** 主机综合巡检：系统资源、磁盘挂载、关键目录大小、Podman 容器与镜像、Top 进程、superagent 服务状态。 */
  async inspect(): Promise<Record<string, unknown>> {
    const totalMb = Math.round(totalmem() / 1024 / 1024)
    const freeMb = Math.round(freemem() / 1024 / 1024)
    const usedMb = totalMb - freeMb
    const keyDirs = [
      this.opts.stateDir,
      this.opts.workspaceRoot,
      this.opts.projectsRoot,
      join(this.homeDir, 'superagent-cache'),
      join(this.homeDir, 'superagent-tools'),
    ].filter((d): d is string => Boolean(d))

    const [df, du, psTop, containers, images, svc] = await Promise.all([
      this.runner('df', ['-h', '--output=source,size,used,avail,pcent,target'], { timeoutMs: 8_000 }),
      keyDirs.length > 0
        ? this.runner('du', ['-sh', ...keyDirs], { timeoutMs: 12_000 })
        : Promise.resolve({ code: 0, out: '' }),
      this.runner('ps', ['-eo', 'pid,ppid,user,%cpu,%mem,etime,comm', '--sort=-%cpu'], { timeoutMs: 8_000 }),
      this.runner('podman', ['ps', '-a', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}'], { timeoutMs: 10_000 }),
      this.runner('podman', ['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}\t{{.CreatedSince}}'], { timeoutMs: 10_000 }),
      this.runner('systemctl', ['--user', 'show', 'superagent.service', '-p', 'ActiveState,SubState,MainPID,MemoryCurrent,ExecMainStartTimestamp'], { timeoutMs: 8_000 }),
    ])

    return {
      host: {
        hostname: hostname(),
        platform: `${platform()} ${release()}`,
        uptimeHours: Number((uptime() / 3600).toFixed(1)),
        cpuCount: cpus().length,
        loadAvg: loadavg().map(n => Number(n.toFixed(2))),
        memoryMb: { total: totalMb, used: usedMb, free: freeMb, usedPct: totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0 },
      },
      superagentService: svc.code === 0 ? svc.out.trim() : svc.out.trim() || 'unavailable',
      diskUsage: df.code === 0 ? df.out.trim().split(/\r?\n/).slice(0, 20) : [df.out.trim()],
      directorySizes: du.out.trim() ? du.out.trim().split(/\r?\n/).slice(0, 20) : [],
      topProcesses: psTop.code === 0 ? psTop.out.trim().split(/\r?\n/).slice(0, 16) : [],
      podmanContainers: containers.code === 0 ? containers.out.trim().split(/\r?\n/).filter(Boolean).slice(0, 30) : [],
      podmanImages: images.code === 0 ? images.out.trim().split(/\r?\n/).filter(Boolean).slice(0, 30) : [],
    }
  }

  /** 查看宿主机 systemd 日志（默认 superagent.service）。 */
  async logs(input: { unit?: string; lines?: number; priority?: string; grep?: string; scope?: 'user' | 'system' } = {}): Promise<{ ok: boolean; unit: string; lines: string[]; error?: string }> {
    const unit = (input.unit?.trim() || 'superagent.service')
    if (!UNIT_RE.test(unit)) return { ok: false, unit, lines: [], error: '服务名称不合法' }
    const count = Math.max(10, Math.min(300, Math.trunc(input.lines ?? 80)))
    const args = [
      ...(input.scope === 'system' ? [] : ['--user']),
      '-u', unit,
      '-n', String(count),
      '--no-pager',
    ]
    if (input.priority && /^(emerg|alert|crit|err|warning|notice|info|debug|[0-7])$/i.test(input.priority.trim())) {
      args.push('-p', input.priority.trim())
    }
    const r = await this.runner('journalctl', args, { timeoutMs: 12_000 })
    if (r.code !== 0) return { ok: false, unit, lines: [], error: r.out.trim() || `journalctl 退出码 ${r.code}` }
    let lines = r.out.split(/\r?\n/).filter(Boolean)
    if (input.grep && input.grep.trim()) {
      const needle = input.grep.trim().toLowerCase()
      lines = lines.filter(l => l.toLowerCase().includes(needle))
    }
    return { ok: true, unit, lines: lines.slice(-count) }
  }

  /** 浏览宿主机目录。 */
  listDir(rawPath: string): { ok: true; path: string; entries: Array<{ name: string; kind: 'dir' | 'file' | 'link'; size?: number }> } | { ok: false; error: string } {
    const target = this.expandPath(rawPath)
    let real: string
    try {
      real = realpathSync(target)
    } catch {
      return { ok: false, error: `目录不存在：${target}` }
    }
    try {
      const dirents = readdirSync(real, { withFileTypes: true }).slice(0, 150)
      const entries = dirents.map(d => {
        if (d.isDirectory()) return { name: d.name, kind: 'dir' as const }
        if (d.isSymbolicLink()) return { name: d.name, kind: 'link' as const }
        let size: number | undefined
        try { size = statSync(join(real, d.name)).size } catch { /* ignore */ }
        return { name: d.name, kind: 'file' as const, ...(size !== undefined ? { size } : {}) }
      })
      return { ok: true, path: real, entries }
    } catch (error) {
      return { ok: false, error: `无法读取目录：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** 读取宿主机文本文件（自动拒绝敏感密钥文件与二进制文件）。 */
  readFile(rawPath: string, startLine = 1, maxLines = 120): { ok: true; path: string; text: string; totalLines: number; truncated: boolean } | { ok: false; error: string } {
    const target = this.expandPath(rawPath)
    let real: string
    try {
      real = realpathSync(target)
    } catch {
      return { ok: false, error: `文件不存在：${target}` }
    }
    if (isSensitiveHostPath(target) || isSensitiveHostPath(real)) {
      return { ok: false, error: '该路径属于敏感凭据/密钥文件，安全策略禁止直接读取。' }
    }
    let st
    try {
      st = lstatSync(real)
    } catch {
      return { ok: false, error: '无法读取文件信息' }
    }
    if (!st.isFile()) return { ok: false, error: '目标不是普通文件' }
    const readSize = Math.min(st.size, MAX_READ_BYTES)
    const buf = Buffer.alloc(readSize)
    const fd = openSync(real, 'r')
    try {
      readSync(fd, buf, 0, readSize, 0)
    } finally {
      closeSync(fd)
    }
    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
      return { ok: false, error: `目标为二进制文件（${st.size} 字节），不适合文本读取` }
    }
    const lines = buf.toString('utf8').split(/\r?\n/)
    const from = Math.max(1, Math.trunc(startLine))
    const take = Math.max(1, Math.min(250, Math.trunc(maxLines)))
    const slice = lines.slice(from - 1, from - 1 + take)
    const text = slice.map((l, idx) => `${from + idx}: ${l}`).join('\n')
    return {
      ok: true,
      path: real,
      text,
      totalLines: lines.length,
      truncated: st.size > MAX_READ_BYTES || from - 1 + take < lines.length,
    }
  }

  /** 查看 Podman 容器列表。 */
  async podmanPs(all = true): Promise<HostCmdResult> {
    const args = ['ps', ...(all ? ['-a'] : []), '--format', 'table {{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}']
    return this.runner('podman', args, { timeoutMs: 12_000 })
  }

  /** 查看 Podman 镜像列表。 */
  async podmanImages(): Promise<HostCmdResult> {
    return this.runner('podman', ['images', '--format', 'table {{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}\t{{.CreatedSince}}'], { timeoutMs: 12_000 })
  }

  /** 查看指定容器的日志尾部。 */
  async podmanLogs(container: string, tail = 100): Promise<HostCmdResult> {
    const name = container.trim()
    if (!PODMAN_TARGET_RE.test(name)) return { code: 1, out: '容器名称或 ID 不合法' }
    const n = Math.max(10, Math.min(400, Math.trunc(tail)))
    return this.runner('podman', ['logs', '--tail', String(n), name], { timeoutMs: 12_000 })
  }

  /** 执行 Podman 维护动作（仅在经 L3 二次确认后由调用方调用）。 */
  async podmanAction(action: 'stop' | 'rm' | 'prune_images' | 'prune_containers', target?: string): Promise<HostCmdResult> {
    if (action === 'prune_images') return this.runner('podman', ['image', 'prune', '-f'], { timeoutMs: 60_000 })
    if (action === 'prune_containers') return this.runner('podman', ['container', 'prune', '-f'], { timeoutMs: 60_000 })
    const clean = (target ?? '').trim()
    if (!PODMAN_TARGET_RE.test(clean)) return { code: 1, out: '缺少合法的容器名称或 ID' }
    if (action === 'stop') return this.runner('podman', ['stop', '-t', '10', clean], { timeoutMs: 25_000 })
    return this.runner('podman', ['rm', '-f', clean], { timeoutMs: 25_000 })
  }

  /** 查询 systemd 服务状态。 */
  async serviceStatus(unit: string, scope: 'user' | 'system' = 'user'): Promise<HostCmdResult> {
    const clean = unit.trim() || 'superagent.service'
    if (!UNIT_RE.test(clean)) return { code: 1, out: '服务名称不合法' }
    const args = [...(scope === 'system' ? [] : ['--user']), 'status', '--no-pager', '-n', '20', clean]
    return this.runner('systemctl', args, { timeoutMs: 10_000 })
  }

  /** 启停或重启 systemd 服务（仅在经 L3 二次确认后调用；重启 superagent 自身时延迟触发以确保回复送达）。 */
  async serviceControl(unit: string, action: 'start' | 'stop' | 'restart', scope: 'user' | 'system' = 'user'): Promise<{ ok: boolean; scheduled?: boolean; out: string }> {
    const clean = unit.trim()
    if (!UNIT_RE.test(clean)) return { ok: false, out: '服务名称不合法' }
    const isSelfRestart = scope === 'user' && action === 'restart' && (clean === 'superagent' || clean === 'superagent.service')
    if (isSelfRestart) {
      const timer = setTimeout(() => {
        void this.runner('systemctl', ['--user', 'restart', clean], { timeoutMs: 30_000 })
      }, 1500)
      timer.unref?.()
      return { ok: true, scheduled: true, out: `已安排 1.5 秒后重启 ${clean}，请稍候 3~5 秒再查询状态。` }
    }
    const args = [...(scope === 'system' ? [] : ['--user']), action, clean]
    const r = await this.runner('systemctl', args, { timeoutMs: 30_000 })
    return { ok: r.code === 0, out: r.out.trim() || (r.code === 0 ? `${action} ${clean} 已执行` : `systemctl 退出码 ${r.code}`) }
  }

  /** 构建宿主机命令执行环境：统一注入共享编译工具链/缓存、PATH 与按需代理变量。 */
  private buildCommandEnv(opts?: { useProxy?: boolean }): Record<string, string> {
    const shared = buildSharedHostDevEnv({
      homeDir: this.homeDir,
      includeGlobalInstallPrefixes: true,
      ensureDirs: false,
    })
    const extra: Record<string, string> = { ...shared.env }
    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    const curPath = process.env[pathKey] ?? (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin')
    const merged: string[] = []
    for (const dir of [...shared.pathDirs, ...curPath.split(process.platform === 'win32' ? ';' : ':')]) {
      if (dir && !merged.includes(dir)) merged.push(dir)
    }
    extra[pathKey] = merged.join(process.platform === 'win32' ? ';' : ':')
    const proxy = this.opts.getProxy?.()
    if (opts?.useProxy !== false && proxy?.enabled && proxy.applyToHostExec) {
      Object.assign(extra, buildProxyEnv(proxy))
    }
    return extra
  }

  /** 解析父目录的真实路径并检查是否命中敏感路径黑名单，防止通过符号链接绕过保护。 */
  private checkWritablePath(rawPath: string): { ok: true; target: string } | { ok: false; error: string } {
    const trimmed = rawPath.trim()
    if (!trimmed) return { ok: false, error: '文件路径不能为空' }
    const target = this.expandPath(trimmed)
    if (isSensitiveHostPath(target)) {
      return { ok: false, error: '该路径属于敏感凭据/密钥文件，安全策略禁止直接写入或修改。' }
    }
    try {
      const real = realpathSync(target)
      if (isSensitiveHostPath(real)) {
        return { ok: false, error: '目标文件实际指向敏感凭据/密钥路径，安全策略禁止修改。' }
      }
      return { ok: true, target: real }
    } catch {
      const parent = dirname(target)
      try {
        const realParent = realpathSync(parent)
        const resolvedViaParent = join(realParent, basename(target))
        if (isSensitiveHostPath(resolvedViaParent)) {
          return { ok: false, error: '目标路径位于敏感凭据保护范围内，安全策略禁止写入。' }
        }
      } catch { /* 父目录尚未创建 */ }
      return { ok: true, target }
    }
  }

  /** 写入或追加宿主机文本文件（自动原子落盘，严格拦截敏感密钥/凭据路径）。 */
  writeFile(rawPath: string, content: string, opts: { append?: boolean; mkdir?: boolean } = {}): { ok: true; path: string; bytes: number; appended: boolean } | { ok: false; error: string } {
    const checked = this.checkWritablePath(rawPath)
    if (!checked.ok) return checked
    const target = checked.target
    if (typeof content !== 'string') return { ok: false, error: 'content 必须是字符串' }
    const bytes = Buffer.byteLength(content, 'utf8')
    try {
      if (opts.mkdir !== false) mkdirSync(dirname(target), { recursive: true })
      if (opts.append) {
        writeFileSync(target, content, { encoding: 'utf8', flag: 'a' })
      } else {
        const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
        try {
          writeFileSync(tmp, content, 'utf8')
          renameSync(tmp, target)
        } catch (err) {
          try { unlinkSync(tmp) } catch { /* ignore */ }
          throw err
        }
      }
      return { ok: true, path: target, bytes, appended: Boolean(opts.append) }
    } catch (error) {
      return { ok: false, error: `写入文件失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** 精确替换宿主机文本文件中的目标片段（原子写回，禁止修改敏感密钥/凭据文件）。 */
  editFile(rawPath: string, targetText: string, replacement: string, opts: { replaceAll?: boolean } = {}): { ok: true; path: string; replacements: number } | { ok: false; error: string } {
    if (!targetText) return { ok: false, error: '要替换的原文本 target 不能为空' }
    if (typeof replacement !== 'string') return { ok: false, error: 'replacement 必须是字符串' }
    const checked = this.checkWritablePath(rawPath)
    if (!checked.ok) return checked
    let real: string
    try {
      real = realpathSync(checked.target)
    } catch {
      return { ok: false, error: `文件不存在：${checked.target}` }
    }
    if (isSensitiveHostPath(real)) {
      return { ok: false, error: '该路径属于敏感凭据/密钥文件，安全策略禁止修改。' }
    }
    let st
    try {
      st = lstatSync(real)
    } catch {
      return { ok: false, error: '无法读取文件状态' }
    }
    if (!st.isFile()) return { ok: false, error: '目标不是普通文件' }
    const rawBuf = readFileSync(real)
    if (rawBuf.subarray(0, Math.min(rawBuf.length, 4096)).includes(0)) {
      return { ok: false, error: '目标为二进制文件，不支持文本替换' }
    }
    const existing = rawBuf.toString('utf8')
    const count = existing.split(targetText).length - 1
    if (count === 0) return { ok: false, error: '未在文件中找到目标文本片段 target' }
    if (count > 1 && !opts.replaceAll) {
      return { ok: false, error: `目标文本在文件中匹配到 ${count} 处，请提供更长上下文确保唯一，或传入 replaceAll=true` }
    }
    const updated = opts.replaceAll ? existing.split(targetText).join(replacement) : existing.replace(targetText, replacement)
    const tmp = `${real}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, updated, 'utf8')
      renameSync(tmp, real)
      return { ok: true, path: real, replacements: opts.replaceAll ? count : 1 }
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      return { ok: false, error: `写回文件失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** 查看宿主机进程列表（支持按关键词过滤与按 cpu/mem/pid 排序）。 */
  async processes(input: { grep?: string; sortBy?: 'cpu' | 'mem' | 'pid'; limit?: number } = {}): Promise<{ ok: boolean; lines: string[]; error?: string }> {
    const limit = Math.max(5, Math.min(80, Math.trunc(input.limit ?? 30)))
    const sortArg = input.sortBy === 'mem' ? '-%mem' : input.sortBy === 'pid' ? 'pid' : '-%cpu'
    const r = process.platform === 'win32'
      ? await this.runner('tasklist', ['/FO', 'CSV', '/NH'], { timeoutMs: 10_000 })
      : await this.runner('ps', ['-eo', 'pid,ppid,user,%cpu,%mem,etime,args', `--sort=${sortArg}`], { timeoutMs: 10_000 })
    if (r.code !== 0) return { ok: false, lines: [], error: r.out.trim() || `ps 退出码 ${r.code}` }
    const all = r.out.split(/\r?\n/).filter(Boolean)
    const header = all[0] && process.platform !== 'win32' ? [all[0]] : []
    let body = process.platform !== 'win32' ? all.slice(1) : all
    if (input.grep && input.grep.trim()) {
      const needle = input.grep.trim().toLowerCase()
      body = body.filter(l => l.toLowerCase().includes(needle))
    }
    return { ok: true, lines: [...header, ...body.slice(0, limit)] }
  }

  /** 向宿主机指定进程发送终止信号（禁止结束 PID <= 1 或自身守护进程）。 */
  killProcess(pidInput: number, signalInput = 'SIGTERM'): { ok: boolean; message: string } {
    const pid = Math.trunc(pidInput)
    if (!Number.isInteger(pid) || pid <= 1) return { ok: false, message: '拒绝操作系统关键进程（PID 必须大于 1）' }
    if (pid === process.pid) return { ok: false, message: '禁止直接向当前 superagentd 主进程发送终止信号（重启服务请使用 service_control）' }
    const sig = signalInput.trim().toUpperCase() || 'SIGTERM'
    if (sig !== 'SIGTERM' && sig !== 'SIGKILL' && sig !== 'SIGHUP') {
      return { ok: false, message: 'signal 仅支持 SIGTERM / SIGKILL / SIGHUP' }
    }
    try {
      process.kill(pid, sig)
      return { ok: true, message: `已向进程 ${pid} 发送 ${sig}` }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return { ok: false, message: `进程 ${pid} 不存在或已退出` }
      if (code === 'EPERM') return { ok: false, message: `权限不足，无法终止进程 ${pid}` }
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 列出宿主机 systemd 服务（user 或 system 域）。 */
  async serviceList(input: { scope?: 'user' | 'system'; grep?: string; state?: string } = {}): Promise<{ ok: boolean; scope: 'user' | 'system'; lines: string[]; error?: string }> {
    const scope = input.scope === 'system' ? 'system' : 'user'
    const args = [
      ...(scope === 'system' ? [] : ['--user']),
      'list-units', '--type=service', '--all', '--no-pager', '--plain',
      ...(input.state && /^[a-z]+$/i.test(input.state.trim()) ? [`--state=${input.state.trim()}`] : []),
    ]
    const r = await this.runner('systemctl', args, { timeoutMs: 10_000 })
    if (r.code !== 0) return { ok: false, scope, lines: [], error: r.out.trim() || `systemctl 退出码 ${r.code}` }
    let lines = r.out.split(/\r?\n/).filter(Boolean)
    if (input.grep && input.grep.trim()) {
      const needle = input.grep.trim().toLowerCase()
      lines = lines.filter(l => l.toLowerCase().includes(needle))
    }
    return { ok: true, scope, lines: lines.slice(0, 80) }
  }

  /** 通过直连或代理发起 HTTP/HTTPS 探测（用于 SA助手主动排查 404/400、端口转发及上游接口状态）。 */
  async httpProbe(input: {
    url: string
    method?: string
    headers?: Record<string, string>
    timeoutSec?: number
    followRedirects?: boolean
    useProxy?: boolean
  }): Promise<{ ok: boolean; status?: number; location?: string; headers?: Record<string, string>; latencyMs: number; bodyPreview?: string; error?: string }> {
    const rawUrl = input.url.trim()
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return { ok: false, latencyMs: 0, error: `URL 格式无效：${rawUrl}` }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, latencyMs: 0, error: '仅支持 http:// 或 https:// 探测' }
    }
    const method = (input.method?.trim() || 'GET').toUpperCase()
    if (!['GET', 'HEAD', 'OPTIONS', 'POST'].includes(method)) {
      return { ok: false, latencyMs: 0, error: 'method 仅支持 GET / HEAD / OPTIONS / POST' }
    }
    const timeoutMs = Math.max(1_000, Math.min(30_000, Math.trunc((input.timeoutSec ?? 10) * 1000)))
    const hasSurrogate = containsSentinelSurrogate(parsed.toString())
      || Object.values(input.headers ?? {}).some(containsSentinelSurrogate)
    if (hasSurrogate) {
      if (!this.opts.sentinel) {
        return {
          ok: false,
          status: 403,
          latencyMs: 0,
          error: '检测到 Sentinel 代位凭据令牌（ghosyn_surr_*），但当前未启用宿主机 Sentinel 代位代理，已拦截探测请求。',
        }
      }
      const startedSent = Date.now()
      try {
        const sentRes = await this.opts.sentinel.forwardRequest({
          targetUrl: parsed.toString(),
          method,
          headers: input.headers,
          timeoutMs,
        })
        if (sentRes.blocked) {
          return {
            ok: false,
            status: sentRes.status,
            latencyMs: Date.now() - startedSent,
            error: sentRes.reason || sentRes.body,
          }
        }
        const headerSnapshot: Record<string, string> = {}
        for (const k of ['content-type', 'cache-control', 'etag', 'location', 'server', 'content-length']) {
          if (sentRes.headers[k] !== undefined) headerSnapshot[k] = sentRes.headers[k]!
        }
        return {
          ok: sentRes.status >= 200 && sentRes.status < 400,
          status: sentRes.status,
          ...(headerSnapshot.location ? { location: headerSnapshot.location } : {}),
          headers: headerSnapshot,
          latencyMs: Date.now() - startedSent,
          ...(method !== 'HEAD' && sentRes.body ? { bodyPreview: sentRes.body.slice(0, 1000) } : {}),
        }
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - startedSent,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    const proxy = this.opts.getProxy?.()
    const fetcher = input.useProxy
      ? createProxyFetch(() => proxy?.url ? { ...proxy, enabled: true } : { ...DEFAULT_PROXY_SETTINGS, enabled: true })
      : createProxyFetch(() => (proxy?.enabled && input.useProxy !== false ? proxy : undefined))

    const started = Date.now()
    try {
      const res = await fetcher(parsed, {
        method,
        ...(input.headers ? { headers: input.headers } : {}),
        redirect: input.followRedirects === false ? 'manual' : 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const headerSnapshot: Record<string, string> = {}
      for (const k of ['content-type', 'cache-control', 'etag', 'location', 'server', 'content-length']) {
        const v = res.headers.get(k)
        if (v !== null) headerSnapshot[k] = v
      }
      const text = method === 'HEAD' ? '' : await res.text().catch(() => '')
      return {
        ok: res.status >= 200 && res.status < 400,
        status: res.status,
        ...(headerSnapshot.location ? { location: headerSnapshot.location } : {}),
        headers: headerSnapshot,
        latencyMs: Date.now() - started,
        ...(text ? { bodyPreview: text.slice(0, 1000) } : {}),
      }
    } catch (error) {
      const rawErr = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: scrubProxyUrl(rawErr, proxy?.url),
      }
    }
  }

  /** 宿主机网络与端口诊断（监听端口、FlClash/Mihomo 状态与关键服务探测）。 */
  async netDiag(input: { checkProxy?: boolean; urls?: string[] } = {}): Promise<Record<string, unknown>> {
    const ssPromise = process.platform === 'win32'
      ? Promise.resolve({ code: 0, out: '' })
      : this.runner('ss', ['-tlnp'], { timeoutMs: 8_000 })
    const proxy = this.opts.getProxy?.() ?? DEFAULT_PROXY_SETTINGS
    const proxyPromise = input.checkProxy !== false ? probeMihomoProxy(proxy) : Promise.resolve(undefined)
    const urls = (input.urls ?? ['http://127.0.0.1:8787/api/health', 'http://127.0.0.1:80/api/health'])
      .filter(u => /^https?:\/\//i.test(u))
      .slice(0, 5)
    const probesPromise = Promise.all(urls.map(async u => ({ url: u, ...(await this.httpProbe({ url: u, timeoutSec: 5, followRedirects: false })) })))

    const [ss, proxyResult, urlProbes] = await Promise.all([ssPromise, proxyPromise, probesPromise])
    return {
      listeningSockets: ss.code === 0 ? ss.out.trim().split(/\r?\n/).slice(0, 40) : [ss.out.trim()],
      ...(proxyResult ? { proxy: proxyResult } : {}),
      urlProbes,
    }
  }

  /** 查询 FlClash / Mihomo 代理与策略组节点状态。 */
  async proxyStatus(): Promise<ProxyProbeResult> {
    const proxy = this.opts.getProxy?.() ?? DEFAULT_PROXY_SETTINGS
    return probeMihomoProxy(proxy)
  }

  /** 控制宿主机 FlClash / Mihomo 代理（切换模式/切换节点/测速/重启 mihomo.service）。 */
  async proxyControl(input: { op: 'set_mode' | 'select_node' | 'test_delay' | 'restart'; mode?: string; group?: string; node?: string; url?: string }): Promise<{ ok: boolean; message: string; data?: unknown }> {
    if (input.op === 'restart') {
      const r = await this.serviceControl('mihomo.service', 'restart', 'user')
      return { ok: r.ok, message: r.out }
    }
    const proxy = this.opts.getProxy?.() ?? DEFAULT_PROXY_SETTINGS
    return controlMihomoProxy(proxy, {
      op: input.op,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.group ? { group: input.group } : {}),
      ...(input.node ? { node: input.node } : {}),
      ...(input.url ? { url: input.url } : {}),
    })
  }

  /** 在宿主机执行运维命令（仅在经确认或处于系统级自主模式下由调用方调用）。 */
  async exec(command: string, opts: { cwd?: string; timeoutSec?: number; useProxy?: boolean } = {}): Promise<HostCmdResult> {
    const cmd = command.trim()
    if (!cmd) return { code: 1, out: '命令不能为空' }
    const timeoutMs = Math.max(5, Math.min(3600, Math.trunc(opts.timeoutSec ?? 90))) * 1000
    const cwd = opts.cwd ? this.expandPath(opts.cwd) : this.homeDir
    const env = this.buildCommandEnv({ useProxy: opts.useProxy })
    if (process.platform === 'win32') {
      return this.runner('powershell', ['-NoProfile', '-Command', cmd], { timeoutMs, cwd, env })
    }
    return this.runner('bash', ['-lc', cmd], { timeoutMs, cwd, env })
  }
}
