/**
 * R5 多 AI 工具 DAG 协同编排测试回归：
 * 1. `wireCorePlugins` 全链路：`MissionService` -> `host.createTicket(..., runner)` 第 8 参数精确透传；
 * 2. 单条 DAG 内 `claude-code` / `codex` / `opencode` / `agy` / `pi`（兼容 `pi-cli` 归一化）/ `script` / `approval` 多引擎节点创建与推进；
 * 3. 跨工具上下文接力：同 `projectId` 继承 `worktree`/`direct`，无固定 `projectId` 时经 `validateCustomDir` 安全校验后透传上游 `cwd`，并在 Prompt 中注入 `runnerId`、`cwd`、`commitSha`、`artifacts`；
 * 4. `cancelMission` 中止运行中节点并调用 `stopTicket`；
 * 5. `retryNode` / `POST /api/missions/:id/nodes/:key/retry` 的 `cascade` 级联重跑与 `listMissions`/`getMission` 节点字段回填。
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wireCorePlugins } from '../src/runtime/plugin-wiring.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { MissionStore } from '../src/missions/store.ts'
import { MissionService, type TicketHandoffInfo } from '../src/missions/service.ts'
import { createMissionsPlugin } from '../src/missions/plugin.ts'
import type { AdminHost, TicketDetailView } from '../src/admin/host.ts'
import type { PluginRouteContext } from '../src/plugins/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function invokePluginRoute(
  plugin: ReturnType<typeof createMissionsPlugin>,
  events: EventLog,
  method: string,
  routeWithQuery: string,
  body?: unknown,
): Promise<{ handled: boolean; status: number; body: any }> {
  return new Promise(resolve => {
    const url = new URL(`http://127.0.0.1/api${routeWithQuery}`)
    const req = new EventEmitter() as IncomingMessage
    req.method = method
    req.url = `/api${routeWithQuery}`
    const res = {} as ServerResponse
    let status = 200
    let payload: unknown

    const ctx: PluginRouteContext = {
      req,
      res,
      url,
      method,
      route: url.pathname.replace(/^\/api/, ''),
      events,
      sendJson: (_r, s, b) => {
        status = s
        payload = b
        resolve({ handled: true, status, body: payload })
      },
      parseJsonBody: async () => body ?? {},
      invalid: (_r, issues) => {
        status = 400
        payload = { error: 'invalid', issues }
        resolve({ handled: true, status, body: payload })
      },
      decodeSegment: v => {
        try { return decodeURIComponent(v) } catch { return undefined }
      },
      clampInt: (v, fallback, min, max) => {
        const n = Number(v)
        if (!Number.isFinite(n)) return fallback
        return Math.max(min, Math.min(max, Math.trunc(n)))
      },
    }

    Promise.resolve(plugin.handleRoute?.(ctx)).then(handled => {
      if (!handled) resolve({ handled: false, status: 404, body: undefined })
    })
  })
}

describe('R5 — DAG 多 AI 工具协同编排全链路', () => {
  it('wireCorePlugins 精确透传第 8 参数 runner，并在 list/get 响应中回填 runnerId/model/ticketStatus', async () => {
    const root = makeTempDir('sa-mt-wire-')
    const stateDir = join(root, 'state')
    const workspaceRoot = join(root, 'ws')
    const repoDir = join(root, 'repo-app')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
    mkdirSync(repoDir, { recursive: true })

    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const plugins = new PluginRegistry({ db })

    let ticketSeq = 0
    const tickets = new Map<string, {
      id: string
      text: string
      model?: string
      projectId?: string
      projectMode?: string
      runner?: any
      cwd?: string
      status: 'open' | 'ended'
      stage: TicketDetailView['stage']
      outcome?: string
      summary?: string
      artifacts?: string[]
      commitSha?: string
    }>()

    const createTicketSpy = vi.fn(async (
      text: string,
      model?: string,
      _secrets?: string[],
      projectId?: string,
      _collab?: boolean,
      _goal?: any,
      projectMode?: 'copy' | 'direct' | 'worktree',
      runner?: any,
    ) => {
      ticketSeq += 1
      const ticketId = `t_mt_${ticketSeq}`
      const cwd = runner?.customDir ?? repoDir
      tickets.set(ticketId, {
        id: ticketId,
        text,
        model: runner?.model ?? model,
        projectId,
        projectMode,
        runner,
        cwd,
        status: 'open',
        stage: { stage: 'working' },
      })
      return {
        ticketId,
        triggerId: `trg_${ticketSeq}`,
        threadId: `th_${ticketSeq}`,
        threadKey: `tk_${ticketSeq}`,
      }
    })
    const stopTicketSpy = vi.fn((ticketId: string, reason?: string) => {
      const t = tickets.get(ticketId)
      if (t) {
        t.status = 'ended'
        t.outcome = 'stopped'
        t.summary = reason ?? 'stopped'
      }
    })

    const fakeHost = {
      createTicket: createTicketSpy,
      stopTicket: stopTicketSpy,
      ticketPrefs: (id: string) => {
        const t = tickets.get(id)
        if (!t) return undefined
        return {
          runnerId: t.runner?.runnerId ?? 'pi',
          ...(t.model ? { model: t.model } : {}),
          ...(t.cwd ? { cwd: t.cwd } : {}),
        }
      },
      ticket: (id: string) => {
        const t = tickets.get(id)
        if (!t) return undefined
        return {
          id: t.id,
          title: t.id,
          status: t.status,
          stage: t.stage,
          needsPerson: false,
          outcome: t.outcome,
          runnerId: t.runner?.runnerId ?? 'pi',
          cwd: t.cwd,
          model: {
            ref: t.model ?? 'default/model',
            label: t.model ?? 'default',
            providerName: 'default',
            source: 'person',
          },
          workspace: { path: join(workspaceRoot, t.id), exists: false, fileCount: 0 },
        } as unknown as TicketDetailView
      },
    } as unknown as AdminHost

    const bundle = wireCorePlugins({
      db,
      stateDir,
      workspaceRoot,
      plugins,
      ledger,
      events,
      redact: s => s,
      isPaused: () => false,
      getAdminHost: () => fakeHost,
      getDirector: () => undefined,
      getTicketSummary: id => {
        const t = tickets.get(id)
        if (!t || t.status !== 'ended') return undefined
        return {
          title: t.id,
          outcome: t.outcome,
          summary: t.summary,
          artifacts: t.artifacts,
          commitSha: t.commitSha,
        }
      },
      afterCommit: fn => fn(),
    })

    const missionPlugin = plugins.get('missions')!
    expect(missionPlugin.directorPromptSection?.({ channel: 'web', userId: 'u1' })).toContain('claude-code')

    // 通过 HTTP POST /missions 创建覆盖全部 6 种引擎 + 审批闸门的协同计划
    const createdRes = await invokePluginRoute(missionPlugin, events, 'POST', '/missions', {
      title: '多 AI 引擎全栈协同',
      goal: 'Claude 编码 -> Codex 审查 -> OpenCode 补测 -> AGY 联调 -> 人工审批 -> Pi 收尾 -> Script 校验',
      autoStart: true,
      nodes: [
        {
          key: 'code',
          title: 'Claude Code 编码',
          kind: 'ticket',
          prompt: '实现核心服务模块',
          config: {
            runnerId: 'claude-code',
            model: 'claude-sonnet-4-6',
            thinkingLevel: 'high',
            permissionMode: 'acceptEdits',
            customDir: repoDir,
          },
        },
        {
          key: 'review',
          title: 'Codex 审查',
          kind: 'ticket',
          dependsOn: ['code'],
          prompt: '审查上一阶段代码并修复隐患',
          config: {
            runnerId: 'codex',
            model: 'gpt-5-codex',
            permissionMode: 'auto',
            inheritUpstreamWorkdir: true,
          },
        },
        {
          key: 'polish',
          title: 'OpenCode 与 AGY 前后并行',
          kind: 'ticket',
          dependsOn: ['review'],
          prompt: '补充边界单测',
          config: { runnerId: 'opencode', model: 'deepseek/deepseek-chat' },
        },
        {
          key: 'ui',
          title: 'AGY 端到端验证',
          kind: 'ticket',
          dependsOn: ['review'],
          prompt: '执行端到端浏览器联调',
          config: { runnerId: 'agy', permissionMode: 'bypassPermissions' },
        },
        {
          key: 'gate',
          title: '人工发布拍板',
          kind: 'approval',
          dependsOn: ['polish', 'ui'],
          prompt: '确认无误后放行',
        },
        {
          key: 'fix',
          title: 'Pi 打包收尾',
          kind: 'ticket',
          dependsOn: ['gate'],
          prompt: '整理发布说明并打包',
          config: { runnerId: 'pi-cli' },
        },
        {
          key: 'check',
          title: '确定性清单脚本',
          kind: 'ticket',
          dependsOn: ['fix'],
          prompt: '输出文件清单',
          config: { runnerId: 'script', scriptId: 'workspace-manifest', scriptParams: { subDir: '.' } },
        },
      ],
    })

    expect(createdRes.status).toBe(200)
    const missionId = createdRes.body.item.id as string
    expect(createTicketSpy).toHaveBeenCalledTimes(1)

    // 校验第 8 参数 runner 精确透传给 host.createTicket
    expect(createTicketSpy.mock.calls[0]?.[7]).toEqual({
      runnerId: 'claude-code',
      model: 'claude-sonnet-4-6',
      thinkingLevel: 'high',
      permissionMode: 'acceptEdits',
      customDir: realpathSync(repoDir),
    })

    // 查询 GET /missions 与 GET /missions/:id 验证回填字段
    const listRes = await invokePluginRoute(missionPlugin, events, 'GET', '/missions')
    expect(listRes.status).toBe(200)
    const firstCodeNode = listRes.body.items[0].nodes.find((n: any) => n.key === 'code')
    expect(firstCodeNode.runnerId).toBe('claude-code')
    expect(firstCodeNode.model).toBe('claude-sonnet-4-6')
    expect(firstCodeNode.ticketStatus).toBe('working')

    // 结束 code 节点，验证真实 cwd、commitSha、artifacts 传递给 codex
    const tCode = tickets.get('t_mt_1')!
    tCode.status = 'ended'
    tCode.outcome = 'completed'
    tCode.summary = 'Claude 已完成核心服务编码'
    tCode.commitSha = '11223344aabbccdd'
    tCode.artifacts = ['src/orders.ts', 'tests/orders.spec.ts']
    await bundle.missions.onTicketEnded('t_mt_1', 'completed', tCode.summary, {
      artifacts: tCode.artifacts,
      commitSha: tCode.commitSha,
      cwd: repoDir,
      runnerId: 'claude-code',
    })

    expect(createTicketSpy).toHaveBeenCalledTimes(2)
    const codexCall = createTicketSpy.mock.calls[1]!
    expect(codexCall[7]).toEqual({
      runnerId: 'codex',
      model: 'gpt-5-codex',
      permissionMode: 'auto',
      customDir: realpathSync(repoDir),
    })
    expect(codexCall[0]).toContain('claude-code')
    expect(codexCall[0]).toContain(realpathSync(repoDir))
    expect(codexCall[0]).toContain('11223344aabbccdd')
    expect(codexCall[0]).toContain('src/orders.ts')

    // 结束 review，触发并行 opencode & agy
    const tReview = tickets.get('t_mt_2')!
    tReview.status = 'ended'
    tReview.outcome = 'completed'
    tReview.summary = 'Codex 审查通过'
    await bundle.missions.onTicketEnded('t_mt_2', 'completed', tReview.summary)

    expect(createTicketSpy).toHaveBeenCalledTimes(4)
    expect(createTicketSpy.mock.calls[2]?.[7]).toMatchObject({ runnerId: 'opencode', model: 'deepseek/deepseek-chat' })
    expect(createTicketSpy.mock.calls[3]?.[7]).toMatchObject({ runnerId: 'agy', permissionMode: 'bypassPermissions' })

    // 结束 opencode & agy -> 停在 approval
    for (const tid of ['t_mt_3', 't_mt_4']) {
      const tk = tickets.get(tid)!
      tk.status = 'ended'
      tk.outcome = 'completed'
      await bundle.missions.onTicketEnded(tid, 'completed', `${tid} done`)
    }

    const detailWait = await invokePluginRoute(missionPlugin, events, 'GET', `/missions/${missionId}`)
    expect(detailWait.body.item.nodes.find((n: any) => n.key === 'gate').status).toBe('waiting_approval')

    // 审批通过 -> 启动 pi-cli（已归一化为 pi），且穿透 approval 继承上游安全 cwd
    await bundle.missions.approveNode(missionId, 'gate', { actorId: 'web:admin', planVersion: 1 })
    expect(createTicketSpy).toHaveBeenCalledTimes(5)
    expect(createTicketSpy.mock.calls[4]?.[7]).toEqual({
      runnerId: 'pi',
      customDir: realpathSync(repoDir),
    })

    // 结束 pi -> 启动 script
    const tFix = tickets.get('t_mt_5')!
    tFix.status = 'ended'
    tFix.outcome = 'completed'
    await bundle.missions.onTicketEnded('t_mt_5', 'completed', '打包完成')
    expect(createTicketSpy).toHaveBeenCalledTimes(6)
    expect(createTicketSpy.mock.calls[5]?.[7]).toMatchObject({
      runnerId: 'script',
      scriptId: 'workspace-manifest',
      scriptParams: { subDir: '.' },
    })

    // 结束 script -> 计划完成
    const tCheck = tickets.get('t_mt_6')!
    tCheck.status = 'ended'
    tCheck.outcome = 'completed'
    await bundle.missions.onTicketEnded('t_mt_6', 'completed', '清单已生成')

    const finalDetail = await invokePluginRoute(missionPlugin, events, 'GET', `/missions/${missionId}`)
    expect(finalDetail.body.item.status).toBe('completed')
    expect(finalDetail.body.item.nodes.find((n: any) => n.key === 'fix').runnerId).toBe('pi')
    expect(finalDetail.body.item.nodes.find((n: any) => n.key === 'check').ticketStatus).toBe('completed')
  })

  it('校验上游 cwd 安全性（validateCustomDir 拦截禁区）、支持关闭继承与同 projectId worktree 延续', async () => {
    const root = makeTempDir('sa-mt-guard-')
    const stateDir = join(root, 'state')
    const workspaceRoot = join(root, 'ws')
    const safeDir = join(root, 'safe-repo')
    const forbiddenVaultDir = join(stateDir, 'vault-dir')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
    mkdirSync(safeDir, { recursive: true })
    mkdirSync(forbiddenVaultDir, { recursive: true })

    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const store = new MissionStore(db)
    const dispatched: any[] = []
    const handoffs = new Map<string, TicketHandoffInfo>()

    let seq = 0
    const svc = new MissionService({
      store,
      events,
      pathGuardOptions: { stateDir, workspaceRoot },
      dispatchTicket: async input => {
        seq += 1
        dispatched.push(input)
        return { ticketId: `t_g_${seq}`, triggerId: `trg_${seq}` }
      },
      getTicketHandoff: id => handoffs.get(id),
    })

    // 1. 禁止继承位于 SA_STATE_DIR 内的 cwd
    const mForbidden = await svc.create({
      title: '安全目录校验',
      goal: '拦截非法上游 cwd',
      autoStart: true,
      nodes: [
        { key: 'a', title: '上游', kind: 'ticket', prompt: '执行', config: { runnerId: 'claude-code' } },
        { key: 'b', title: '下游', kind: 'ticket', dependsOn: ['a'], prompt: '续跑', config: { runnerId: 'codex' } },
      ],
    })
    handoffs.set('t_g_1', {
      ticketId: 't_g_1',
      ended: true,
      outcome: 'completed',
      cwd: forbiddenVaultDir,
      runnerId: 'claude-code',
    })
    await svc.onTicketEnded('t_g_1', 'completed', 'done')
    expect(dispatched[1]?.runner?.customDir).toBeUndefined()
    expect(svc.get(mForbidden.id)?.status).toBe('running')

    // 2. inheritUpstreamWorkdir: false 时不继承安全 cwd
    await svc.create({
      title: '显式关闭目录继承',
      goal: 'inheritUpstreamWorkdir=false 时隔离运行',
      autoStart: true,
      nodes: [
        { key: 'a', title: '上游', kind: 'ticket', prompt: '执行', config: { runnerId: 'claude-code', customDir: safeDir } },
        { key: 'b', title: '下游', kind: 'ticket', dependsOn: ['a'], prompt: '独立执行', config: { runnerId: 'pi', inheritUpstreamWorkdir: false } },
      ],
    })
    handoffs.set('t_g_3', {
      ticketId: 't_g_3',
      ended: true,
      outcome: 'completed',
      cwd: safeDir,
      runnerId: 'claude-code',
    })
    await svc.onTicketEnded('t_g_3', 'completed', 'done')
    expect(dispatched[3]?.runner?.runnerId).toBe('pi')
    expect(dispatched[3]?.runner?.customDir).toBeUndefined()

    // 3. 同 projectId 下自动沿用上游 worktree 模式
    await svc.create({
      title: '同项目 worktree 延续',
      goal: '沿用 projectMode=worktree',
      autoStart: true,
      nodes: [
        { key: 'a', title: '开发', kind: 'ticket', prompt: '写代码', config: { runnerId: 'claude-code', projectId: 'p_demo1', projectMode: 'worktree' } },
        { key: 'b', title: '审查', kind: 'ticket', dependsOn: ['a'], prompt: '看代码', config: { runnerId: 'codex', projectId: 'p_demo1' } },
      ],
    })
    handoffs.set('t_g_5', { ticketId: 't_g_5', ended: true, outcome: 'completed', runnerId: 'claude-code' })
    await svc.onTicketEnded('t_g_5', 'completed', 'done')
    expect(dispatched[5]?.projectId).toBe('p_demo1')
    expect(dispatched[5]?.projectMode).toBe('worktree')
    expect(dispatched[5]?.runner?.customDir).toBeUndefined()
  })

  it('cancelMission 中止运行中多引擎工单调用 stopTicket，且 retryNode 支持 cascade 级联重跑', async () => {
    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const store = new MissionStore(db)
    const stopped: Array<{ ticketId: string; reason?: string }> = []
    let seq = 0

    const svc = new MissionService({
      store,
      events,
      dispatchTicket: async () => {
        seq += 1
        return { ticketId: `t_ctrl_${seq}`, triggerId: `trg_${seq}` }
      },
      stopTicket: (ticketId, reason) => {
        stopped.push({ ticketId, reason })
      },
    })
    const plugin = createMissionsPlugin({ missions: svc })

    // 1. 测试 cancelMission 调用 stopTicket 中止全部 running 节点
    const mCancel = await svc.create({
      title: '并行任务取消测试',
      goal: '验证运行中工单被 stopTicket 中止',
      autoStart: true,
      nodes: [
        { key: 'a', title: 'Claude 并行', kind: 'ticket', prompt: 'A', config: { runnerId: 'claude-code' } },
        { key: 'b', title: 'Codex 并行', kind: 'ticket', prompt: 'B', config: { runnerId: 'codex' } },
        { key: 'c', title: '下游汇总', kind: 'ticket', dependsOn: ['a', 'b'], prompt: 'C', config: { runnerId: 'pi' } },
      ],
    })
    const cancelled = svc.cancelMission(mCancel.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.nodes.every(n => n.status === 'cancelled')).toBe(true)
    expect(stopped.map(s => s.ticketId)).toEqual(['t_ctrl_1', 't_ctrl_2'])

    // 2. 测试 POST /api/missions/:id/nodes/:key/retry 支持 cascade: true 级联重置下游
    const mRetry = await svc.create({
      title: '级联重跑测试',
      goal: '重试失败节点时同步重置下游 skipped/cancelled/failed 节点',
      autoStart: true,
      nodes: [
        { key: 'n1', title: '第一步', kind: 'ticket', prompt: 'step1', config: { runnerId: 'claude-code' } },
        { key: 'n2', title: '第二步', kind: 'ticket', dependsOn: ['n1'], prompt: 'step2', config: { runnerId: 'codex' } },
        { key: 'n3', title: '第三步', kind: 'ticket', dependsOn: ['n2'], prompt: 'step3', config: { runnerId: 'agy' } },
      ],
    })
    // 模拟 n1 失败，n2 被跳过，n3 已取消
    await svc.onTicketEnded('t_ctrl_3', 'failed', '编译报错')
    store.updateNode(mRetry.id, 'n2', { status: 'skipped', outputSummary: '前序失败跳过' })
    store.updateNode(mRetry.id, 'n3', { status: 'cancelled', error: '级联取消' })

    const retryRes = await invokePluginRoute(plugin, events, 'POST', `/missions/${mRetry.id}/nodes/n1/retry`, {
      cascade: true,
    })
    expect(retryRes.status).toBe(200)
    const retriedMission = retryRes.body.item
    expect(retriedMission.status).toBe('running')
    const n1 = retriedMission.nodes.find((n: any) => n.key === 'n1')
    const n2 = retriedMission.nodes.find((n: any) => n.key === 'n2')
    const n3 = retriedMission.nodes.find((n: any) => n.key === 'n3')
    expect(n1.status).toBe('running')
    expect(n1.retries).toBe(1)
    expect(n1.ticketId).toBe('t_ctrl_4')
    expect(n2.status).toBe('pending')
    expect(n3.status).toBe('pending')

    // 3. 测试 directorActions.mission_create 校验非法引擎 & 归一化 pi-cli
    const ctx = { sessionId: 's1', channel: 'web' as const, userId: 'u1' }
    await expect(
      plugin.directorActions!.mission_create!({
        title: '非法引擎测试',
        goal: '应报错',
        nodes: [{ key: 'bad', title: 'bad', prompt: 'x', config: { runnerId: 'unknown-cli' } }],
      }, ctx),
    ).rejects.toThrow('配置不合法')

    const dirRes = await plugin.directorActions!.mission_create!({
      title: 'Director 多引擎创建',
      goal: '验证 top-level 字段与 pi-cli 归一化',
      autoStart: false,
      nodes: [
        { key: 's1', title: 'S1', prompt: 'do s1', runnerId: 'pi-cli', permissionMode: 'plan', thinkingLevel: 'low' },
      ],
    }, ctx) as any
    expect(dirRes.ok).toBe(true)
    expect(dirRes.item.nodes[0].runnerId).toBe('pi')
    expect(dirRes.item.nodes[0].config.runnerId).toBe('pi')
    expect(dirRes.item.nodes[0].config.permissionMode).toBe('plan')
  })

  it('Gate2 回归 1：cascade 级联重试递增曾派发下游节点 retries，生成 _r1 避免 reconcileTicketByExecutionId 碰撞旧工单', async () => {
    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const store = new MissionStore(db)

    const ticketsByExec = new Map<string, TicketHandoffInfo>()
    const dispatchedExecIds: string[] = []
    let seq = 0

    const svc = new MissionService({
      store,
      events,
      dispatchTicket: async input => {
        seq += 1
        const ticketId = `t_rec_${seq}`
        dispatchedExecIds.push(input.executionId)
        ticketsByExec.set(input.executionId, {
          ticketId,
          ended: false,
          runnerId: input.runner?.runnerId,
        })
        return { ticketId, triggerId: `trg_${seq}` }
      },
      reconcileTicketByExecutionId: executionId => ticketsByExec.get(executionId),
    })

    const m = await svc.create({
      title: '级联 executionId 防碰撞测试',
      goal: '下游已派发失败后随上游 cascade 重跑应递增 retries 生成 _r1',
      autoStart: true,
      nodes: [
        { key: 'n1', title: '上游编码', kind: 'ticket', prompt: 'code', config: { runnerId: 'claude-code' } },
        { key: 'n2', title: '下游审查', kind: 'ticket', dependsOn: ['n1'], prompt: 'review', config: { runnerId: 'codex' } },
      ],
    })

    // 第一轮：n1 完成 -> n2 派发并生成 _r0 -> n2 失败（记录到外部对账表）
    ticketsByExec.get(dispatchedExecIds[0]!)!.ended = true
    ticketsByExec.get(dispatchedExecIds[0]!)!.outcome = 'completed'
    await svc.onTicketEnded('t_rec_1', 'completed', 'n1 done')
    const n2First = svc.get(m.id)!.nodes.find(n => n.key === 'n2')!
    expect(n2First.executionId).toBe(`exec_${m.id}_n2_r0`)
    expect(n2First.ticketId).toBe('t_rec_2')

    const n2OldInfo = ticketsByExec.get(n2First.executionId!)!
    n2OldInfo.ended = true
    n2OldInfo.outcome = 'failed'
    n2OldInfo.summary = '旧失败结果'
    await svc.onTicketEnded('t_rec_2', 'failed', '旧失败结果')

    // 模拟 n1 被标记为 failed 后触发 cascade: true 级联重跑
    store.updateNode(m.id, 'n1', { status: 'failed', error: '需重新编码' })
    const retried = await svc.retryNode(m.id, 'n1', { cascade: true })
    const n2AfterCascade = retried.nodes.find(n => n.key === 'n2')!
    expect(n2AfterCascade.status).toBe('pending')
    expect(n2AfterCascade.retries).toBe(1)

    // n1 重试新工单完成后，n2 应以 _r1 派生全新工单 t_rec_4，而不是被旧 _r0 对账认领！
    ticketsByExec.get(`exec_${m.id}_n1_r1`)!.ended = true
    ticketsByExec.get(`exec_${m.id}_n1_r1`)!.outcome = 'completed'
    await svc.onTicketEnded('t_rec_3', 'completed', 'n1 v2 done')

    const afterN1V2 = svc.get(m.id)!
    const n2Second = afterN1V2.nodes.find(n => n.key === 'n2')!
    expect(n2Second.status).toBe('running')
    expect(n2Second.executionId).toBe(`exec_${m.id}_n2_r1`)
    expect(n2Second.ticketId).toBe('t_rec_4')
    expect(dispatchedExecIds).toContain(`exec_${m.id}_n2_r1`)
  })

  it('Gate2 回归 2：dispatchTicket 异步挂起期间调用 cancelMission，返回新 ticketId 时自动 stopTicket 且节点保持 cancelled', async () => {
    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const store = new MissionStore(db)

    let resolveDispatch!: (v: { ticketId: string; triggerId: string }) => void
    const stopped: Array<{ ticketId: string; reason?: string }> = []

    const svc = new MissionService({
      store,
      events,
      dispatchTicket: () => new Promise(resolve => {
        resolveDispatch = resolve
      }),
      stopTicket: (ticketId, reason) => {
        stopped.push({ ticketId, reason })
      },
    })

    // autoStart=true 启动 create()，此时它会在 await dispatchTicket 处挂起
    const createPromise = svc.create({
      title: '派单并发取消竞态测试',
      goal: '验证派单未返回前取消不会产生僵尸 running 节点',
      autoStart: true,
      nodes: [
        { key: 'code', title: '耗时派单', kind: 'ticket', prompt: 'run', config: { runnerId: 'claude-code' } },
      ],
    })

    // 等微任务进入 dispatchTicket 并挂起
    await Promise.resolve()
    await Promise.resolve()

    const listMid = svc.list().items
    expect(listMid).toHaveLength(1)
    const mid = listMid[0]!.id
    expect(listMid[0]!.nodes[0]!.status).toBe('dispatching')

    // 派单尚未返回时取消整个计划
    const cancelled = svc.cancelMission(mid)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.nodes[0]!.status).toBe('cancelled')

    // 此时异步 dispatchTicket 迟到返回了新工单号
    resolveDispatch({ ticketId: 't_late_999', triggerId: 'trg_late' })
    await createPromise

    const finalMission = svc.get(mid)!
    expect(finalMission.status).toBe('cancelled')
    expect(finalMission.nodes[0]!.status).toBe('cancelled')
    expect(stopped).toEqual([{ ticketId: 't_late_999', reason: 'mission cancelled during dispatch' }])
  })

  it('Gate2 回归 3：并行分支节点被外部停止（cancelled）且下游存在依赖节点时计划正常结束，不卡死在 running', async () => {
    const db = new DatabaseSync(':memory:')
    const events = new EventLog(db)
    const store = new MissionStore(db)
    let seq = 0

    const svc = new MissionService({
      store,
      events,
      dispatchTicket: async () => {
        seq += 1
        return { ticketId: `t_par_${seq}`, triggerId: `trg_${seq}` }
      },
    })

    const m = await svc.create({
      title: '并行分支外部中止结算测试',
      goal: 'b 外部停止后，c 被自动跳过且计划退出 running',
      autoStart: true,
      nodes: [
        { key: 'a', title: '分支 A', kind: 'ticket', prompt: 'A', config: { runnerId: 'claude-code' } },
        { key: 'b', title: '分支 B', kind: 'ticket', prompt: 'B', config: { runnerId: 'codex' } },
        { key: 'c', title: '下游 C', kind: 'ticket', dependsOn: ['b'], prompt: 'C', config: { runnerId: 'pi' } },
      ],
    })

    // 分支 A 正常完成，分支 B 被外部停止（stopped -> cancelled）
    await svc.onTicketEnded('t_par_1', 'completed', 'A 完成')
    await svc.onTicketEnded('t_par_2', 'stopped', '人工外部停止 B')

    const settled = svc.get(m.id)!
    expect(settled.status).toBe('cancelled')
    const nodeA = settled.nodes.find(n => n.key === 'a')!
    const nodeB = settled.nodes.find(n => n.key === 'b')!
    const nodeC = settled.nodes.find(n => n.key === 'c')!
    expect(nodeA.status).toBe('completed')
    expect(nodeB.status).toBe('cancelled')
    expect(nodeC.status).toBe('skipped')
    expect(nodeC.finishedAt).toBeTruthy()
  })
})
