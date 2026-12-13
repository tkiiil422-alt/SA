/**
 * SA助手后台盯盘看门狗（Director Watchdog）。
 *
 * 设计原则：
 * - 纯内存 / SQLite 低开销巡检（默认每 60 秒一轮），平时 **0 Token 消耗**，非常适合小主机长期运行；
 * - 仅在真正检测到「工单静默卡死」「DAG 节点待审批或失败」「长耗时任务阶段里程碑」「主机磁盘不足」时，
 *   通过 `DirectorBridge.notify()` 精准触发主动自愈、飞书一键审批卡片或简洁进度播报。
 */
import type { ActivityLog } from '../executor/activity.ts'
import type { AdminHost, TicketSummaryView } from '../admin/host.ts'
import type { Effects } from '../effects/effects.ts'
import type { OptionsStore } from '../admin/options.ts'
import type { EventLog } from '../ledger/events.ts'
import type { PluginRegistry } from '../plugins/registry.ts'
import type { DirectorBridge } from './bridge.ts'
import type { HostOpsService } from './host-ops.ts'

export interface DirectorWatchdogDeps {
  bridge: DirectorBridge
  host: Pick<AdminHost, 'overview' | 'listTickets'> & Partial<Pick<AdminHost, 'ticket' | 'secretRequests'>>
  effects?: Pick<Effects, 'kickWaitingLaunch'>
  options: OptionsStore
  events: EventLog
  activity?: Pick<ActivityLog, 'list'>
  plugins?: PluginRegistry
  hostOps?: Pick<HostOpsService, 'proxyStatus' | 'serviceControl'>
  sweepDirector?: () => number
  /** 巡检周期（毫秒），默认 60_000；测试中可手动调用 `tick()` 而不依赖真实定时器。 */
  intervalMs?: number
  now?: () => Date
  onError?: (error: unknown) => void
}

interface MissionNodeBrief {
  key: string
  title: string
  status: string
  prompt?: string
  artifacts?: string[]
  error?: string
}

interface MissionBrief {
  id: string
  title: string
  status: string
  planVersion: number
  sessionId?: string | null
  summary?: string
  nodes: MissionNodeBrief[]
}

const DEFAULT_INTERVAL_MS = 60_000
const STALL_COOLDOWN_MS = 10 * 60_000
const DISK_ALERT_COOLDOWN_MS = 6 * 60 * 60_000
/** 代理持续异常时按 2h → 4h → 6h 指数退避，防止同一条代理告警每 15 分钟刷屏污染所有会话。 */
const PROXY_ALERT_BASE_COOLDOWN_MS = 2 * 60 * 60_000
const PROXY_ALERT_MAX_COOLDOWN_MS = 6 * 60 * 60_000
const MAX_MILESTONES_PER_TICKET = 2
const HOLD_NOTE = /(?:已达到预算上限|(?:额度|配额|预算|限流|quota|rate limit).{0,20}(?:等待|暂停|上限|耗尽|重试|exceeded)|等待(?:人工|授权|审批|确认|额度|配额)|已手动停止|已取消执行)/i
const time = (iso?: string) => iso ? Date.parse(iso) || 0 : 0
const stageOf = ({ stage }: TicketSummaryView): string => typeof stage === 'string'
  ? stage : stage.stage === 'working' && stage.action === 'queued' ? 'queued' : stage.stage

export class DirectorWatchdog {
  private readonly doNow: () => Date
  private readonly intervalMs: number
  private timer?: ReturnType<typeof setInterval>
  private ticking = false
  private readonly stallNotifiedAt = new Map<string, { at: number; lastAt: number; fingerprint: string; resumed?: boolean }>()
  private readonly pressure = new Set<string>()
  private readonly milestoneSent = new Map<string, { count: number; lastAt: number; lastStep?: string }>()
  private readonly missionApprovalSent = new Set<string>()
  private readonly missionFailedNotified = new Set<string>()
  private diskAlertUntil = 0
  private proxyAlertUntil = 0
  private proxyFailStreak = 0

  constructor(private readonly deps: DirectorWatchdogDeps) {
    this.doNow = deps.now ?? (() => new Date())
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** 执行单轮低开销巡检（可被单元测试直接调用）。 */
  async tick(): Promise<void> {
    if (this.ticking) return
    const cfg = this.deps.options.get().director
    if (!cfg.enabled) return
    this.ticking = true
    try {
      const nowMs = this.doNow().getTime()
      this.deps.sweepDirector?.()
      await this.checkOpenTickets(nowMs, cfg.stallMinutes ?? 8, cfg.milestoneMinutes ?? 5)
      await this.checkMissions()
      await this.checkHostHealth(nowMs)
      await this.checkProxyHealth(nowMs)
      this.pruneCaches(nowMs)
    } catch (error) {
      this.deps.onError?.(error)
    } finally {
      this.ticking = false
    }
  }

  private async checkOpenTickets(nowMs: number, stallMinutes: number, milestoneMinutes: number): Promise<void> {
    const stallMs = stallMinutes > 0 ? Math.max(2, stallMinutes) * 60_000 : 0
    const milestoneMs = milestoneMinutes > 0 ? milestoneMinutes * 60_000 : 0
    if (!stallMs && !milestoneMs) return

    // Newest-first lists otherwise leave the oldest, quietest tickets permanently invisible.
    const { host, activity, events, effects } = this.deps
    const overview = host.overview()
    if (overview.paused) return
    const running = new Map(overview.runningSteps?.map(r => [r.id, r]))
    const awaitingGrant = new Set(host.secretRequests?.().filter(r => r.status === 'pending').map(r => r.ticketId))
    const open = new Map<string, TicketSummaryView>()
    for (let offset = 0; ; ) {
      const page = host.listTickets({ status: 'open', limit: 100, offset })
      const before = open.size
      for (const ticket of page.items) open.set(ticket.id, ticket)
      offset += page.items.length
      if (offset >= page.total || open.size === before) break
    }
    for (const id of this.stallNotifiedAt.keys()) if (!open.has(id)) this.stallNotifiedAt.delete(id)
    for (const id of this.milestoneSent.keys()) if (!open.has(id)) this.milestoneSent.delete(id)
    for (const id of this.pressure.keys()) if (!open.has(id)) this.pressure.delete(id)

    for (const tk of open.values()) {
      try {
        const stage = stageOf(tk)
        if (tk.status !== 'open' || tk.needsPerson || awaitingGrant.has(tk.id) || (stage !== 'working' && stage !== 'queued')) continue
        const queued = stage === 'queued'
        const step = running.get(tk.id)
        if (queued && step) continue // inconsistent snapshot; let the scheduler settle
        const act = activity?.list(tk.id)
        const items = act?.items ?? []
        const latestUser = items.findLast(e => e.kind === 'user' && e.tool !== 'follow_up')
        const start = Math.max(time(tk.createdAt), time(step?.since), time(latestUser?.at),
          queued || (!step?.since && !latestUser && !items.length) ? time(tk.updatedAt) : 0)
        if (!Number.isFinite(Date.parse(tk.createdAt)) || nowMs < start) continue
        const last = items.findLast(e => time(e.at) >= start && e.kind !== 'user' && e.phase !== 'usage'
          && (e.kind !== 'turn' || e.phase === 'approval' || HOLD_NOTE.test(e.summary)))
        if (last?.phase === 'approval' || (last?.kind === 'turn' && HOLD_NOTE.test(last.summary))) continue
        const real = items.findLast(e => time(e.at) >= start && e.kind !== 'turn' && e.kind !== 'user' && e.phase !== 'usage')
        const progress = Math.max(time(real?.at), time(act?.lastWorkerOutputAt))
        const lastAt = Math.max(start, progress)
        const idleMs = nowMs - lastAt
        const elapsedMs = nowMs - start
        const hasStarted = Boolean(real || act?.lastWorkerOutputAt) && progress >= start
        const previous = this.stallNotifiedAt.get(tk.id)
        if (!queued && previous && !previous.resumed && progress > previous.at && real?.status !== 'error') {
          events.add({ kind: 'ticket.progress_resumed', level: 'info', ticketId: tk.id,
            text: '执行器再次产生有效活动，任务结果仍待验收', data: { fingerprint: previous.fingerprint } })
          previous.resumed = true
        }
        // Tools can build silently for a long time. Even after the grace period, silence only warrants a check.
        const grace = real?.kind === 'tool' && real.status === 'running' ? 2 * stallMs : stallMs
        const saturated = queued && overview.slots && overview.slots.used >= overview.slots.max
        if (!saturated) this.pressure.delete(tk.id)
        if (stallMs && idleMs >= grace) {
          if (saturated) {
            if (!this.pressure.has(tk.id)) {
              this.pressure.add(tk.id)
              events.add({ kind: 'ticket.queue_pressure', ticketId: tk.id, level: 'info', text: '工位已满，任务仍在排队，未重派' })
            }
            continue
          }
          const reason = queued ? 'queue_stalled' : hasStarted ? 'progress_stalled' : 'launch_stalled'
          if (previous && (lastAt <= previous.lastAt || nowMs - previous.at < STALL_COOLDOWN_MS)) continue

          // Confirm against the current assignment before doing anything; the row may have changed
          // during a prior notification. No inference from the presence of an external session ID.
          const current = host.ticket?.(tk.id)
          if (host.ticket && (!current || current.id !== tk.id || current.status !== 'open' || current.needsPerson
            || stageOf(current) !== stage || current.outcome || current.attention || current.delivery)) continue
          const assignment = current?.assignments.at(-1)
          if (assignment && (assignment.state === 'ended' || (assignment.state === 'pending') !== queued
            || time(assignment.startedAt ?? assignment.createdAt) > nowMs - grace)) continue
          const currentAct = activity?.list(tk.id, 0, 1)
          if (currentAct?.last !== act?.last || currentAct?.lastWorkerOutputAt !== act?.lastWorkerOutputAt) continue
          const run = assignment?.id || String(start)
          const fingerprint = `ticket:${tk.id}:${reason}:${run}`
          const warnings = events.list({ ticketId: tk.id, level: 'warn', limit: 24 })
          if (warnings.some(w => w.kind === 'budget.blocked' && time(w.at) >= start)) continue
          // Reuse the persisted warning ledger after restart. A heartbeat is not a new episode.
          const history = warnings.filter(w => w.kind === 'ticket.stalled' &&
            (w.data as { fingerprint?: string } | undefined)?.fingerprint === fingerprint)
          if (history.length >= 2 || history.some(w => time(w.at) >= lastAt || nowMs - time(w.at) < STALL_COOLDOWN_MS)) continue

          const idleMinutes = Math.max(1, Math.floor(idleMs / 60_000))
          const label = queued ? '排队尚未启动' : hasStarted ? '执行中未见新进展' : '启动后尚无有效输出'
          // Only an unstarted, existing Pi launch may be nudged. Never retry an assignment,
          // create a ticket or stop an external process to resolve uncertain delivery.
          let kicked = false
          if (queued && effects && current && assignment?.state === 'pending' && !assignment.startedAt && !assignment.report
            && !current.assignments.some(a => a.state === 'running') && !current.canRetry
            && Number.isFinite(Date.parse(assignment.createdAt)) && !current.assignments.some(a => a.id !== assignment.id && a.state === 'pending')
            && !current.externalSessionId && (!current.runnerId || current.runnerId === 'pi')
            && !current.project?.preparing && !hasStarted && history.length === 0
            && this.deps.options.get().director.autoHeal && this.deps.options.get().director.maxAutoHealRounds > 0) {
            const check = host.overview()
            if (!check.paused && check.slots?.used < check.slots?.max && !check.runningSteps?.some(r => r.id === tk.id)
              && !host.secretRequests?.().some(r => r.ticketId === tk.id && r.status === 'pending')) {
              kicked = effects.kickWaitingLaunch(tk.id, assignment.id)
            }
          }
          // Explicitly failed, retryable reports still use the pre-existing bounded repair policy.
          const failed = !queued && current?.canRetry && !current.externalSessionId && !current.runnerId
            && !step && !assignment && current.reports.at(-1)?.state === 'failed'
          this.stallNotifiedAt.set(tk.id, { at: nowMs, lastAt, fingerprint })
          events.add({
            kind: 'ticket.stalled', ticketId: tk.id, level: 'warn', text: label,
            data: { reason, fingerprint, idleMinutes, diagnosticOnly: !failed, kicked },
          })
          await this.deps.bridge.notify({
            kind: 'ticket.stalled', ticketId: tk.id, title: tk.title, idleMinutes,
            stage: label, fingerprint, diagnosticOnly: !failed, kicked,
          })
          continue
        }

        if (queued || !real || !milestoneMs || elapsedMs < milestoneMs) continue
        const rec = this.milestoneSent.get(tk.id)
        const lastStepText = real.kind === 'think' ? '正在分析' : `${real.tool ? `[${real.tool}] ` : ''}${real.summary || ''}`.trim()
        if (rec && (rec.count >= MAX_MILESTONES_PER_TICKET || nowMs - rec.lastAt < milestoneMs || rec.lastStep === lastStepText)) continue
        this.milestoneSent.set(tk.id, { count: (rec?.count ?? 0) + 1, lastAt: nowMs, lastStep: lastStepText })
        await this.deps.bridge.notify({
          kind: 'milestone.progress', ticketId: tk.id, title: tk.title,
          elapsedMinutes: Math.max(1, Math.round(elapsedMs / 60_000)), stage, lastStep: lastStepText,
        })
      } catch (error) {
        this.deps.onError?.(error) // a missing/failed snapshot must not blind the rest of the queue
      }
    }
  }

  private async checkMissions(): Promise<void> {
    if (!this.deps.plugins) return
    const res = await this.deps.plugins.dispatchDirectorQuery(
      'missions_list',
      { limit: 15 },
      { sessionId: 'watchdog', channel: 'web', userId: 'watchdog' },
    ).catch(() => undefined)
    if (!res || !res.matched) return
    const items = ((res.result as { items?: MissionBrief[] })?.items) ?? []
    for (const m of items) {
      // 1. 待人工审批节点 -> 自动发飞书一键审批卡片
      for (const n of m.nodes) {
        if (n.status !== 'waiting_approval') continue
        const key = `${m.id}:${n.key}:v${m.planVersion}`
        if (this.missionApprovalSent.has(key)) continue
        this.missionApprovalSent.add(key)
        await this.deps.bridge.notify({
          kind: 'mission.waiting_approval',
          missionId: m.id,
          missionTitle: m.title,
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          nodeKey: n.key,
          nodeTitle: n.title,
          planVersion: m.planVersion,
          ...(n.prompt ? { prompt: n.prompt } : {}),
          ...(n.artifacts && n.artifacts.length > 0 ? { artifacts: n.artifacts } : {}),
        })
      }

      // 2. 失败的 DAG 计划 -> 唤醒 SA助手主动排查并局部重试
      if (m.status === 'failed') {
        const failedNodes = m.nodes.filter(n => n.status === 'failed').map(n => ({
          key: n.key,
          title: n.title,
          ...(n.error ? { error: n.error } : {}),
        }))
        if (failedNodes.length === 0) continue
        const failKey = `${m.id}:v${m.planVersion}:${failedNodes.map(n => n.key).join(',')}`
        if (this.missionFailedNotified.has(failKey)) continue
        this.missionFailedNotified.add(failKey)
        await this.deps.bridge.notify({
          kind: 'mission.failed',
          missionId: m.id,
          missionTitle: m.title,
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          failedNodes,
          summary: m.summary || `节点 ${failedNodes.map(n => n.title).join('、')} 执行失败`,
        })
      }
    }
  }

  private async checkHostHealth(nowMs: number): Promise<void> {
    if (nowMs < this.diskAlertUntil) return
    try {
      const ov = this.deps.host.overview()
      if (typeof ov.host?.diskFreeGb === 'number' && ov.host.diskFreeGb > 0 && ov.host.diskFreeGb < 2) {
        this.diskAlertUntil = nowMs + DISK_ALERT_COOLDOWN_MS
        await this.deps.bridge.notify({
          kind: 'host.alert',
          alertKey: 'disk_low',
          title: '主机磁盘剩余空间不足 2GB',
          summary: `当前主机磁盘剩余仅 ${ov.host.diskFreeGb.toFixed(2)} GB，可能影响容器启动或任务产出。你可以让我执行清理旧镜像/孤儿工作区。`,
        })
      }
    } catch { /* best effort */ }
  }

  private async checkProxyHealth(nowMs: number): Promise<void> {
    if (!this.deps.hostOps || nowMs < this.proxyAlertUntil) return
    const opts = this.deps.options.get()
    if (!opts.proxy.enabled) return
    try {
      let res = await this.deps.hostOps.proxyStatus()
      if (res.ok) {
        this.proxyFailStreak = 0
        return
      }
      // 节点瞬时抖动容错：首次失败后等待 2s 即时复检一次，通过则不误报
      this.proxyFailStreak += 1
      await new Promise(r => setTimeout(r, 2_000))
      const immediateRecheck = await this.deps.hostOps.proxyStatus().catch(() => undefined)
      if (immediateRecheck?.ok) {
        this.proxyFailStreak = 0
        return
      }
      if (immediateRecheck) res = immediateRecheck

      const backoffFactor = Math.min(3, Math.max(1, this.proxyFailStreak))
      this.proxyAlertUntil = nowMs + Math.min(PROXY_ALERT_MAX_COOLDOWN_MS, PROXY_ALERT_BASE_COOLDOWN_MS * backoffFactor)
      let healed = false
      const controllerUp = Boolean(res.details?.controllerReachable)
      // 仅当控制面也不可达（core 确实掉线）时才尝试重启 systemd mihomo.service，避免 FlClash 托管模式下无效重启
      if (opts.director.autoHeal && !controllerUp) {
        const restarted = await this.deps.hostOps.serviceControl('mihomo.service', 'restart', 'user').catch(() => ({ ok: false, out: '' }))
        if (restarted.ok) {
          await new Promise(r => setTimeout(r, 2_000))
          const recheck = await this.deps.hostOps.proxyStatus().catch(() => ({ ok: false }))
          healed = recheck.ok
          if (healed) this.proxyFailStreak = 0
        }
      }
      try {
        this.deps.events.add({
          kind: 'proxy.unhealthy',
          level: healed ? 'info' : 'warn',
          text: healed
            ? '检测到宿主机代理异常，看门狗已自动重启 mihomo.service 并恢复连通'
            : `检测到宿主机代理不可达（${opts.proxy.url}）`,
          data: { url: opts.proxy.url, healed, controllerReachable: controllerUp, streak: this.proxyFailStreak },
        })
      } catch { /* best effort */ }
      await this.deps.bridge.notify({
        kind: 'host.alert',
        alertKey: 'proxy_unhealthy',
        title: healed ? '宿主机代理已自动恢复' : '宿主机代理连接异常',
        summary: healed
          ? `检测到代理 ${opts.proxy.url} 一度中断，看门狗已自动重启 mihomo.service 并确认恢复正常。`
          : `宿主机代理 ${opts.proxy.url} 连续复检不可达（${res.message}），请检查 FlClash / mihomo.service 或节点可用性。`,
      })
    } catch { /* best effort */ }
  }

  private pruneCaches(nowMs: number): void {
    if (this.missionApprovalSent.size > 300) this.missionApprovalSent.clear()
    if (this.missionFailedNotified.size > 300) this.missionFailedNotified.clear()
    for (const [k, { at }] of this.stallNotifiedAt) {
      if (nowMs - at > 24 * 60 * 60_000) this.stallNotifiedAt.delete(k)
    }
  }
}
