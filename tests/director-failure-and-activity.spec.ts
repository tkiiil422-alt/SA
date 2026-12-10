/**
 * 回归测试：
 * 1. `detectFakeSuccessOutcome` 假成功语义兜底识别（拦截退出码 0 但 API/鉴权/空输出报错，同时不误杀正常完工汇报）；
 * 2. `DirectorBridge` 网页端派单失败/自愈超限自动镜像推送到 IM（且零写入 IM 会话上下文，不污染聊天记录）；
 * 3. `DirectorWatchdog` 重开工单按本轮续跑时间计时，避免误报「已运行 172 分钟」，并跳过「外部会话就绪」样板步骤；
 * 4. `ActivityLog.list(..., before)` SQLite 向前游标分页（`hasMore` / `oldestSeq`），支持工作台按需加载更早历史步进。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { DirectorBridge } from '../src/director/bridge.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorWatchdog } from '../src/director/watchdog.ts'
import { ActivityLog } from '../src/executor/activity.ts'
import { detectFakeSuccessOutcome } from '../src/executor/runner-executor.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dbs.length > 0) {
    try { dbs.pop()!.close() } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('fake-success detection, web-failure IM mirror, watchdog run timing & activity pagination', () => {
  it('detectFakeSuccessOutcome catches exit-0 API/auth/stderr failures while never false-flagging real completed work', () => {
    // 1. 退出码 0 但无输出且 stderr 明确报错 -> 拦截
    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: '',
      stderr: 'Error: 401 Unauthorized - Invalid API key',
      artifacts: [],
      hadSubstantiveTools: false,
    })).toContain('stderr 报错')

    // 2. 退出码 0、未调任何工具且输出 API Error / 未登录 / 网关问候复读 -> 拦截
    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: 'Invalid API key · Please run /login',
      stderr: '',
      artifacts: [],
      hadSubstantiveTools: false,
    })).toContain('异常/拒绝特征')

    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: 'API Error: 502 Bad Gateway',
      stderr: '',
      artifacts: [],
      hadSubstantiveTools: false,
    })).toBeDefined()

    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: 'Hi! How can I help you today?',
      stderr: '',
      artifacts: [],
      hadSubstantiveTools: false,
    })).toBeDefined()

    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: '抱歉，我没有权限执行该操作，无法完成该任务。',
      stderr: '',
      artifacts: [],
      hadSubstantiveTools: false,
    })).toBeDefined()

    // 3. 正常执行过工具且汇报里提到 "API Error: 502" 已修复 -> 绝不误杀
    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: '已完成排查并修复了之前报 API Error: 502 的问题，单测全部通过。',
      stderr: '',
      artifacts: [],
      hadSubstantiveTools: true,
    })).toBeUndefined()

    // 4. 有实际产物文件 -> 绝不误杀
    expect(detectFakeSuccessOutcome({
      ok: true,
      stdout: '',
      stderr: 'warning: minor deprecation error ignored',
      artifacts: ['output/report.md'],
      hadSubstantiveTools: false,
    })).toBeUndefined()
  })

  it('mirrors web-dispatched ticket failure alerts to active IM channels without polluting IM session messages', async () => {
    const root = tempDir('sa-web-mirror-')
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const store = new DirectorStore(db)
    const optsDef = defaultOptions({})
    optsDef.director.enabled = true
    optsDef.director.autoHeal = false
    optsDef.director.notifyScope = 'all'
    optsDef.wechat.enabled = true
    optsDef.wechat.routingMode = 'director'
    optsDef.wechat.allowedUsers = ['wx_owner']
    const options = new OptionsStore(join(root, 'options.json'), optsDef)

    const host = {
      overview: () => ({ paused: false, acceptMode: 'auto', slots: { used: 0, max: 3, reservedForPerson: 1 }, tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 }, attentionTickets: [] }),
      listTickets: () => ({ total: 0, items: [] }),
      ticket: () => undefined,
      createTicket: async () => ({ ticketId: 't_1', triggerId: 'tr_1', threadId: 'th_1', threadKey: 'cli:th_1', decision: 'accept' as const }),
    } as unknown as AdminHost

    const director = new DirectorService({
      host,
      options,
      ledger,
      events,
      store,
      redact: s => s,
      callTool: async () => ({ ok: true, status: 200, latencyMs: 5, text: 'ok', toolCalls: [] }),
    })

    // 创建网页会话与微信会话，将失败工单仅绑定到网页会话
    const webSess = store.getOrCreateSession('web', 'console')
    const wxSess = store.getOrCreateSession('wechat', 'wx_owner')
    store.linkTicket('t_web_fail', webSess)

    const sentWx: string[] = []
    const bridge = new DirectorBridge({
      director,
      options,
      host,
      events,
      sendWechat: async m => { sentWx.push(m.text) },
    })

    await bridge.notify({
      kind: 'ticket.attention',
      ticketId: 't_web_fail',
      title: '网页端部署任务',
      state: 'failed',
      summary: '执行器 claude-code 返回 API Error: 502',
    })

    // 1. 网页会话记录了该失败事件
    expect(store.recentMessages(webSess.id, 10).some(m => m.content.includes('网页端部署任务'))).toBe(true)
    // 2. 微信收到了实时异常推送提醒
    expect(sentWx).toHaveLength(1)
    expect(sentWx[0]).toContain('网页端任务异常提醒')
    expect(sentWx[0]).toContain('网页端部署任务')
    // 3. 微信会话消息库保持 0 污染（未写入 director_messages，也未压入 undelivered）
    expect(store.recentMessages(wxSess.id, 10)).toHaveLength(0)
    expect(store.takeUndelivered(wxSess.id)).toHaveLength(0)

    director.close()
  })

  it('DirectorWatchdog measures elapsed minutes from current reopened run and skips boilerplate startup notes', async () => {
    const root = tempDir('sa-wd-reopen-')
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const events = new EventLog(db)
    const optsDef = defaultOptions({})
    optsDef.director.enabled = true
    optsDef.director.milestoneMinutes = 5
    optsDef.director.stallMinutes = 10
    const options = new OptionsStore(join(root, 'options.json'), optsDef)

    // 工单 3 小时前创建，但 17 秒前刚重新打开续跑，且仅记录了「外部会话就绪」样板步进
    const now = new Date('2026-12-09T17:00:00.000Z')
    const created3hAgo = '2026-12-09T14:00:00.000Z'
    const reopened17sAgo = '2026-12-09T16:59:43.000Z'

    // 注入历史活动与刚续跑的 user + 外部会话就绪
    let fakeNow = new Date(reopened17sAgo)
    const timedActivity = new ActivityLog(() => fakeNow, db)
    timedActivity.recordUser('tk_reopen', '继续深入分析', { mode: 'reply', runnerId: 'claude-code' })
    fakeNow = new Date('2026-12-09T16:59:46.000Z')
    timedActivity.note('tk_reopen', '引擎 [claude-code] 外部会话就绪：fb76327d-6729')

    const notified: Array<{ kind: string; elapsedMinutes?: number; lastStep?: string }> = []
    const host = {
      overview: () => ({ host: { diskFreeGb: 50 } }),
      listTickets: () => ({
        total: 1,
        items: [{
          id: 'tk_reopen',
          title: '对这个项目进行全面分析',
          status: 'open',
          needsPerson: false,
          stage: { stage: 'working' },
          createdAt: created3hAgo,
          updatedAt: reopened17sAgo,
        }],
      }),
    } as unknown as AdminHost

    let wdNow = now
    const wd = new DirectorWatchdog({
      host,
      options,
      events,
      activity: timedActivity,
      bridge: { notify: async (ev: unknown) => { notified.push(ev as { kind: string; elapsedMinutes?: number; lastStep?: string }) } } as unknown as DirectorBridge,
      now: () => wdNow,
    })

    // 刚续跑 17 秒：绝不得按 3 小时前的 createdAt 误报「已运行 180 分钟」
    await wd.tick()
    expect(notified).toHaveLength(0)

    // 推进到本轮续跑满 6 分钟，但只有样板 note 没有实质步骤：仍不播报「当前正在：外部会话就绪」
    wdNow = new Date('2026-12-09T17:05:50.000Z')
    fakeNow = new Date('2026-12-09T17:05:00.000Z')
    timedActivity.note('tk_reopen', '引擎 [claude-code] 外部会话就绪：fb76327d-6729')
    await wd.tick()
    expect(notified).toHaveLength(0)

    // 记录真实工具步骤后再次巡检：按本轮耗时报「6 分钟」，且展示真实工具步骤
    fakeNow = new Date('2026-12-09T17:05:45.000Z')
    timedActivity.recordToolStart('tk_reopen', { callId: 'c1', tool: 'Read', summary: 'src/backend.rs', runnerId: 'claude-code' })
    await wd.tick()
    expect(notified).toHaveLength(1)
    expect(notified[0]).toMatchObject({ kind: 'milestone.progress', elapsedMinutes: 6 })
    expect(notified[0]?.lastStep).toContain('Read')
    expect(notified[0]?.lastStep).not.toContain('外部会话就绪')

    // 若步骤未变化，即便再过 6 分钟也不重复刷屏同一条步骤
    wdNow = new Date('2026-12-09T17:12:00.000Z')
    fakeNow = new Date('2026-12-09T17:11:30.000Z')
    // 刷新心跳时间但不改步骤内容
    timedActivity.emitDelta('tk_reopen', { kind: 'thought', text: 'thinking' })
    await wd.tick()
    expect(notified).toHaveLength(1)
  })

  it('ActivityLog.list supports backward cursor pagination (before + hasMore + oldestSeq) across SQLite history', () => {
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const activity = new ActivityLog(() => new Date(), db)

    // 写入 25 条步进，验证首屏 limit=10 返回最新 10 条 + hasMore=true，并可按 before 逐页向前翻到第 1 条
    for (let i = 1; i <= 25; i += 1) {
      activity.recordSay('tk_page', `第 ${i} 条进展`)
    }

    const p1 = activity.list('tk_page', 0, 10)
    expect(p1.items).toHaveLength(10)
    expect(p1.items[0]?.summary).toBe('第 16 条进展')
    expect(p1.items[9]?.summary).toBe('第 25 条进展')
    expect(p1.hasMore).toBe(true)
    expect(p1.oldestSeq).toBe(p1.items[0]?.seq)

    const p2 = activity.list('tk_page', 0, 10, p1.oldestSeq!)
    expect(p2.items).toHaveLength(10)
    expect(p2.items[0]?.summary).toBe('第 6 条进展')
    expect(p2.items[9]?.summary).toBe('第 15 条进展')
    expect(p2.hasMore).toBe(true)

    const p3 = activity.list('tk_page', 0, 10, p2.oldestSeq!)
    expect(p3.items).toHaveLength(5)
    expect(p3.items[0]?.summary).toBe('第 1 条进展')
    expect(p3.items[4]?.summary).toBe('第 5 条进展')
    expect(p3.hasMore).toBe(false)
  })
})
