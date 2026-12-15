/**
 * 多浏览器 Profile 隔离、动态站点放行与 Chrome 协同扩展共享标签页状态存储。
 *
 * - 默认 Profile `default` 映射至现有 `browser-personal-v1` 目录，100% 兼容历史登录态；
 * - 新增自定义 Profile（如「工作账号」「个人电商」「测试号」）各自拥有独立用户数据目录 `browser-profile-<id>`，支持多会话并发运行；
 * - 持久化按站点一键放行白名单与 Chrome 扩展共享标签组快照及受控指令队列。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isSiteAllowed, validPublicHostname } from './network.ts'

export interface BrowserProfileRecord {
  id: string
  name: string
  description: string
  color: string
  dirName: string
  isDefault: boolean
  createdAt: string
  lastUsedAt?: string
}

export interface BrowserSiteGrant {
  origin: string
  source: 'console' | 'chrome_extension'
  label: string
  createdAt: string
}

export interface SharedExtensionTab {
  tabId: number
  windowId?: number
  groupId?: number
  title: string
  url: string
  origin: string
  active: boolean
  trusted: boolean
  updatedAt: string
}

export interface ExtensionBridgeCommand {
  id: string
  tabId: number
  action: 'read' | 'highlight' | 'focus'
  payload?: Record<string, unknown>
  createdAt: string
  status: 'pending' | 'done' | 'failed'
  result?: unknown
}

export const DEFAULT_PROFILE_ID = 'default'
export const DEFAULT_PROFILE_DIR = 'browser-personal-v1'
const SAFE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/

export function normalizeOriginStrict(raw: string, allowHttp = false): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 256) return undefined
  try {
    const u = new URL(trimmed)
    const protoOk = u.protocol === 'https:' || (allowHttp && u.protocol === 'http:')
    if (!protoOk || u.username || u.password || u.port || !validPublicHostname(u.hostname)) return undefined
    return u.origin
  } catch {
    return undefined
  }
}

export class BrowserProfileStore {
  private readonly memProfiles = new Map<string, BrowserProfileRecord>()
  private readonly memSites = new Map<string, BrowserSiteGrant>()
  private readonly sharedTabs = new Map<number, SharedExtensionTab>()
  private readonly pendingCommands = new Map<string, ExtensionBridgeCommand>()
  private readonly commandWaiters = new Map<string, Set<() => void>>()
  private readonly pollWaiters = new Set<() => void>()

  constructor(private readonly db?: DatabaseSync) {
    const now = new Date().toISOString()
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS browser_profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          color TEXT NOT NULL DEFAULT '#0ea5e9',
          dir_name TEXT NOT NULL UNIQUE,
          is_default INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS browser_site_grants (
          origin TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'console',
          label TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
      `)
      const hasDefault = this.db.prepare('SELECT id FROM browser_profiles WHERE id = ?').get(DEFAULT_PROFILE_ID)
      if (!hasDefault) {
        this.db.prepare(`
          INSERT INTO browser_profiles (id, name, description, color, dir_name, is_default, created_at, last_used_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, '')
        `).run(DEFAULT_PROFILE_ID, '默认个人档案', '主登录态与 Cookie 隔离目录（兼容原个人浏览器）', '#0ea5e9', DEFAULT_PROFILE_DIR, now)
      }
    } else {
      this.memProfiles.set(DEFAULT_PROFILE_ID, {
        id: DEFAULT_PROFILE_ID,
        name: '默认个人档案',
        description: '主登录态与 Cookie 隔离目录（兼容原个人浏览器）',
        color: '#0ea5e9',
        dirName: DEFAULT_PROFILE_DIR,
        isDefault: true,
        createdAt: now,
      })
    }
  }

  listProfiles(): BrowserProfileRecord[] {
    if (this.db) {
      const rows = this.db.prepare('SELECT * FROM browser_profiles ORDER BY is_default DESC, created_at ASC').all() as Record<string, unknown>[]
      return rows.map(r => this.rowToProfile(r))
    }
    return [...this.memProfiles.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt.localeCompare(b.createdAt))
  }

  getProfile(id?: string): BrowserProfileRecord | undefined {
    const target = (id || DEFAULT_PROFILE_ID).trim() || DEFAULT_PROFILE_ID
    if (this.db) {
      const row = this.db.prepare('SELECT * FROM browser_profiles WHERE id = ?').get(target) as Record<string, unknown> | undefined
      return row ? this.rowToProfile(row) : undefined
    }
    return this.memProfiles.get(target)
  }

  createProfile(input: { id?: string; name: string; description?: string; color?: string }): BrowserProfileRecord {
    const name = input.name.trim().slice(0, 60)
    if (!name) throw new Error('请填写浏览器档案名称')
    const rawId = input.id?.trim().toLowerCase() || `p_${randomBytes(4).toString('hex')}`
    if (!SAFE_PROFILE_ID_RE.test(rawId) || rawId === DEFAULT_PROFILE_ID) {
      throw new Error('档案标识仅支持小写字母、数字、下划线或连字符（2-32 位）')
    }
    if (this.getProfile(rawId)) {
      throw new Error(`档案标识 ${rawId} 已存在`)
    }
    const dirName = `browser-profile-${rawId}`
    const color = /^#[0-9a-fA-F]{6}$/.test(input.color ?? '') ? input.color! : '#10b981'
    const description = (input.description ?? '').trim().slice(0, 200)
    const now = new Date().toISOString()
    const rec: BrowserProfileRecord = {
      id: rawId,
      name,
      description,
      color,
      dirName,
      isDefault: false,
      createdAt: now,
    }
    if (this.db) {
      this.db.prepare(`
        INSERT INTO browser_profiles (id, name, description, color, dir_name, is_default, created_at, last_used_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, '')
      `).run(rec.id, rec.name, rec.description, rec.color, rec.dirName, rec.createdAt)
    } else {
      this.memProfiles.set(rec.id, rec)
    }
    return rec
  }

  touchProfile(id: string): void {
    const now = new Date().toISOString()
    if (this.db) {
      this.db.prepare('UPDATE browser_profiles SET last_used_at = ? WHERE id = ?').run(now, id)
    } else {
      const existing = this.memProfiles.get(id)
      if (existing) existing.lastUsedAt = now
    }
  }

  deleteProfile(id: string): boolean {
    const clean = id.trim()
    if (!clean || clean === DEFAULT_PROFILE_ID) {
      throw new Error('不能删除默认浏览器档案')
    }
    if (this.db) {
      const info = this.db.prepare('DELETE FROM browser_profiles WHERE id = ? AND is_default = 0').run(clean)
      return (info.changes ?? 0) > 0
    }
    return this.memProfiles.delete(clean)
  }

  // ---- 动态按站点一键放行 ----

  listSiteGrants(): BrowserSiteGrant[] {
    if (this.db) {
      const rows = this.db.prepare('SELECT * FROM browser_site_grants ORDER BY created_at DESC').all() as Record<string, unknown>[]
      return rows.map(r => ({
        origin: String(r.origin),
        source: r.source === 'chrome_extension' ? 'chrome_extension' : 'console',
        label: String(r.label ?? ''),
        createdAt: String(r.created_at),
      }))
    }
    return [...this.memSites.values()]
  }

  grantSite(rawOrigin: string, opts?: { source?: 'console' | 'chrome_extension'; label?: string; allowHttp?: boolean }): BrowserSiteGrant {
    const origin = normalizeOriginStrict(rawOrigin, opts?.allowHttp === true)
    if (!origin) {
      throw new Error('仅支持放行合法的公网域名（拒绝内网地址、IP 字面量或非法端口）')
    }
    const now = new Date().toISOString()
    const grant: BrowserSiteGrant = {
      origin,
      source: opts?.source === 'chrome_extension' ? 'chrome_extension' : 'console',
      label: (opts?.label ?? new URL(origin).host).slice(0, 80),
      createdAt: now,
    }
    if (this.db) {
      this.db.prepare(`
        INSERT INTO browser_site_grants (origin, source, label, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(origin) DO UPDATE SET source = excluded.source, label = excluded.label
      `).run(grant.origin, grant.source, grant.label, grant.createdAt)
    } else {
      this.memSites.set(origin, grant)
    }
    return grant
  }

  revokeSite(rawOrigin: string): boolean {
    const trimmed = rawOrigin.trim()
    if (!trimmed) return false
    if (this.db) {
      const info = this.db.prepare('DELETE FROM browser_site_grants WHERE origin = ?').run(trimmed)
      return (info.changes ?? 0) > 0
    }
    return this.memSites.delete(trimmed)
  }

  /** 将静态 SA_BROWSER_ORIGINS 与用户按站点一键放行的白名单合并。 */
  effectiveSites(baseSites: Set<string>): Set<string> {
    const merged = new Set<string>(baseSites)
    for (const grant of this.listSiteGrants()) {
      if (!isSiteAllowed(grant.origin, merged)) {
        merged.add(grant.origin)
      }
    }
    return merged
  }

  // ---- Chrome 协同扩展共享标签页状态桥 ----

  syncSharedTabs(tabs: Array<Omit<SharedExtensionTab, 'updatedAt'>>): SharedExtensionTab[] {
    const now = new Date().toISOString()
    this.sharedTabs.clear()
    for (const t of tabs.slice(0, 50)) {
      if (!Number.isInteger(t.tabId) || t.tabId < 0) continue
      const rawUrl = String(t.url || '').trim()
      if (!/^https?:\/\//i.test(rawUrl)) continue
      let safeOrigin = String(t.origin || '').trim()
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
        if (!safeOrigin) safeOrigin = parsed.origin
      } catch {
        continue
      }
      this.sharedTabs.set(t.tabId, {
        ...t,
        title: String(t.title || '').slice(0, 120),
        url: rawUrl.slice(0, 1024),
        origin: safeOrigin.slice(0, 200),
        updatedAt: now,
      })
    }
    return this.listSharedTabs()
  }

  listSharedTabs(): SharedExtensionTab[] {
    return [...this.sharedTabs.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.tabId - b.tabId)
  }

  enqueueExtensionCommand(tabId: number, action: ExtensionBridgeCommand['action'], payload?: Record<string, unknown>): ExtensionBridgeCommand {
    const tab = this.sharedTabs.get(tabId)
    if (!tab || !tab.trusted) {
      throw new Error('目标 Chrome 标签页尚未加入共享标签组或未对该站点放行')
    }
    const cmd: ExtensionBridgeCommand = {
      id: `extcmd_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      tabId,
      action,
      ...(payload ? { payload } : {}),
      createdAt: new Date().toISOString(),
      status: 'pending',
    }
    this.pendingCommands.set(cmd.id, cmd)
    // 清理过旧指令防止内存累积
    while (this.pendingCommands.size > 100) {
      const oldest = this.pendingCommands.keys().next().value
      if (!oldest) break
      this.pendingCommands.delete(oldest)
    }
    if (this.pollWaiters.size > 0) {
      const waiters = [...this.pollWaiters]
      this.pollWaiters.clear()
      for (const wake of waiters) {
        try { wake() } catch { /* ignore */ }
      }
    }
    return cmd
  }

  pollExtensionCommands(): ExtensionBridgeCommand[] {
    return [...this.pendingCommands.values()].filter(c => c.status === 'pending')
  }

  /** 支持 Chrome 扩展可选长轮询（waitMs > 0 时无待处理指令则挂起等待，指令入队即刻唤醒）。 */
  async waitForPendingExtensionCommands(waitMs = 0): Promise<ExtensionBridgeCommand[]> {
    const immediate = this.pollExtensionCommands()
    const clamped = Math.max(0, Math.min(25_000, Math.trunc(waitMs)))
    if (immediate.length > 0 || clamped <= 0) return immediate
    return new Promise(resolve => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pollWaiters.delete(done)
        resolve(this.pollExtensionCommands())
      }
      this.pollWaiters.add(done)
      const timer = setTimeout(done, clamped)
      timer.unref?.()
    })
  }

  getExtensionCommand(id: string): ExtensionBridgeCommand | undefined {
    return this.pendingCommands.get(id)
  }

  completeExtensionCommand(id: string, ok: boolean, result?: unknown): ExtensionBridgeCommand | undefined {
    const cmd = this.pendingCommands.get(id)
    if (!cmd) return undefined
    cmd.status = ok ? 'done' : 'failed'
    cmd.result = result
    const waiters = this.commandWaiters.get(id)
    if (waiters) {
      this.commandWaiters.delete(id)
      for (const notify of waiters) {
        try { notify() } catch { /* ignore */ }
      }
    }
    return cmd
  }

  /** 等待指定 Chrome 扩展指令回执完成或超时（事件驱动，完成即刻唤醒）。 */
  async waitForExtensionCommand(
    id: string,
    timeoutMs = 12_000,
  ): Promise<{ completed: boolean; timedOut: boolean; command?: ExtensionBridgeCommand }> {
    const cur = this.pendingCommands.get(id)
    if (!cur) return { completed: false, timedOut: false }
    if (cur.status !== 'pending') {
      return { completed: true, timedOut: false, command: cur }
    }
    const clampedMs = Math.max(100, Math.min(30_000, Math.trunc(timeoutMs)))
    return new Promise(resolve => {
      let settled = false
      const done = (timedOut: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const set = this.commandWaiters.get(id)
        if (set) {
          set.delete(onDone)
          if (set.size === 0) this.commandWaiters.delete(id)
        }
        const latest = this.pendingCommands.get(id)
        resolve({
          completed: Boolean(latest && latest.status !== 'pending'),
          timedOut: timedOut && (!latest || latest.status === 'pending'),
          command: latest,
        })
      }
      const onDone = () => done(false)
      let set = this.commandWaiters.get(id)
      if (!set) {
        set = new Set()
        this.commandWaiters.set(id, set)
      }
      set.add(onDone)
      const timer = setTimeout(() => done(true), clampedMs)
      timer.unref?.()
    })
  }

  private rowToProfile(row: Record<string, unknown>): BrowserProfileRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      color: String(row.color ?? '#0ea5e9'),
      dirName: String(row.dir_name),
      isDefault: Number(row.is_default) === 1,
      createdAt: String(row.created_at),
      ...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}),
    }
  }
}
