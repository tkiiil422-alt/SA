/**
 * 方案 A（Orca 体感追平包）+ 方案 C（成本安全与架构减债包）后端专项单测：
 * 1. A-1 Worktree 冷启动自动化（`.worktreeinclude`、`sa.worktree.json` 共享目录软链/复制、`setupCommand` / `teardownCommand`、`baseRef`）与连续端口段（最高 10 端口）+ Design Mode 按需脚本注入；
 * 2. A-2 按单文件拉取完整 Diff（含未追踪文件与路径防越界）与审查评论线程化（回复 / 编辑 / 整串解决 / 重开 / 删除）；
 * 3. C-1 账本三级归因（`missionId`、`billingMode`、`missionTotals`、`breakdownByBillingMode`）与官方 CLI Token 费用兜底估算；
 * 4. C-3 DAG 任务计划中间态人工接管 API（`PATCH /missions/:id/nodes/:key`、`POST /missions/:id/nodes/:key/override-output`、`POST /missions/:id/nodes/insert`、乐观锁与费用回填）。
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { PreviewStore, injectDesignMode } from '../src/admin/preview.ts'
import { estimateOfficialCliCostUsd } from '../src/executor/runner-executor.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createMissionsPlugin } from '../src/missions/plugin.ts'
import { MissionService } from '../src/missions/service.ts'
import { MissionStore } from '../src/missions/store.ts'
import type { PluginRouteContext } from '../src/plugins/types.ts'
import { TicketReviewStore } from '../src/projects/review-store.ts'
import { inspectTicketFileDiff, prepareWorktree, removeWorktree } from '../src/projects/worktree.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@ghosyn.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Ghosyn Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\nline 2\n')
  writeFileSync(join(repoDir, '.gitignore'), '.env*\nnode_modules/\n.setup-ok\n')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir })
}

function invokeMissionRoute(
  plugin: ReturnType<typeof createMissionsPlugin>,
  events: EventLog,
  method: string,
  routeWithQuery: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise(resolve => {
    const url = new URL(`http://127.0.0.1/api${routeWithQuery}`)
    const req = new EventEmitter() as IncomingMessage
    req.method = method
    req.url = `/api${routeWithQuery}`
    const res = {} as ServerResponse

    const ctx: PluginRouteContext = {
      req,
      res,
      url,
      method,
      route: url.pathname.replace(/^\/api/, ''),
      events,
      sendJson: (_r, s, b) => resolve({ status: s, body: b }),
      parseJsonBody: async () => body ?? {},
      invalid: (_r, issues) => resolve({ status: 400, body: { error: 'invalid', issues } }),
      decodeSegment: v => {
        try { return decodeURIComponent(v) } catch { return undefined }
      },
      clampInt: (v, fallback, min, max) => {
        const n = Number(v)
        if (!Number.isFinite(n)) return fallback
        return Math.max(min, Math.min(max, Math.trunc(n)))
      },
    }

    void Promise.resolve(plugin.handleRoute?.(ctx)).then(handled => {
      if (!handled) resolve({ status: 404, body: { error: 'not_handled' } })
    })
  })
}

describe('A-1 Worktree 冷启动套件、连续端口段与 Design Mode 注入', () => {
  it('自动执行 .worktreeinclude 拷贝、sa.worktree.json 软链复用、setupCommand 与 teardownCommand，并拦截越界路径', async () => {
    const base = makeTempDir('sa-wt-boot-')
    const repoDir = join(base, 'tree')
    const wsDir = join(base, 'ws-t1')
    const teardownMarker = join(base, 'teardown-ran.txt')
    initGitRepo(repoDir)

    writeFileSync(join(repoDir, '.env.local'), 'API_SECRET=local-dev-123\n')
    mkdirSync(join(repoDir, 'node_modules', 'demo-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 42\n')
    writeFileSync(
      join(repoDir, '.worktreeinclude'),
      ['# 复制本地环境配置', '.env.local', '../outside-secret', '.git/config'].join('\n'),
    )
    writeFileSync(
      join(repoDir, 'sa.worktree.json'),
      JSON.stringify({
        sharedDirectories: ['node_modules'],
        copyStrategy: 'symlink',
        setupCommand: `node -e "process.stdout.write((process.env.SA_PORT_BASE||'')+':'+(process.env.SA_WORKTREE_ID||''))" > .setup-ok`,
        teardownCommand: `node -e "process.stdout.write('cleaned')" > "${teardownMarker}"`,
      }),
    )

    const prep = await prepareWorktree(repoDir, wsDir, 'tk_boot_1', {
      env: { SA_PORT_BASE: '19020', SA_WORKTREE_ID: 'tk_boot_1' },
    })

    expect(prep.usedWorktree).toBe(true)
    expect(prep.branch).toBe('sa/tk_boot_1')
    expect(prep.copied).toEqual(['.env.local'])
    expect(prep.linked).toEqual(['node_modules'])
    expect(prep.warning).toContain('忽略不安全路径')

    const workProject = join(wsDir, 'project')
    expect(readFileSync(join(workProject, '.env.local'), 'utf8')).toContain('API_SECRET=local-dev-123')
    expect(lstatSync(join(workProject, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(workProject, '.setup-ok'), 'utf8')).toBe('19020:tk_boot_1')

    await removeWorktree(repoDir, wsDir)
    expect(existsSync(workProject)).toBe(false)
    expect(readFileSync(teardownMarker, 'utf8')).toBe('cleaned')
  })

  it('PreviewStore 支持最多 10 个端口且优先为并发工单分配连续端口段，Design Mode 脚本按需幂等注入', async () => {
    const db = new DatabaseSync(':memory:')
    const busyPorts = new Set<number>([19001, 19006])
    const store = new PreviewStore({
      db,
      options: () => ({
        enabled: true,
        portStart: 19000,
        portEnd: 19030,
        perTicket: 5,
        publicBase: '',
      }),
      isRunning: () => true,
      probe: async port => !busyPorts.has(port),
    })

    // 19000..19004 因 19001 占用不满足连续 5 端口，19002..19006 因 19006 占用不满足，应精准命中连续段 19007..19011
    const portsA = await store.allocate('tk_a')
    expect(portsA).toEqual([19007, 19008, 19009, 19010, 19011])

    const portsB = await store.allocate('tk_b')
    expect(portsB).toEqual([19012, 19013, 19014, 19015, 19016])

    const rawHtml = '<!doctype html><html><body><main id="app">Hello</main></body></html>'
    const injected = injectDesignMode(rawHtml)
    expect(injected).toContain('data-sa-design="1"')
    expect(injected).toContain('sa-design-pick')
    expect(injected.indexOf('data-sa-design="1"')).toBeLessThan(injected.indexOf('</body>'))
    // 幂等保护：重复调用不二次注入
    expect(injectDesignMode(injected)).toBe(injected)
  })
})

describe('A-2 单文件按需 Diff 与评论线程化存储', () => {
  it('inspectTicketFileDiff 支持已追踪修改与未追踪大文件完整 Diff，并拒绝路径穿越', async () => {
    const base = makeTempDir('sa-file-diff-')
    const repoDir = join(base, 'tree')
    const wsDir = join(base, 'ws-diff')
    initGitRepo(repoDir)

    await prepareWorktree(repoDir, wsDir, 'tk_diff_1', { skipBootstrap: true })
    const workProject = join(wsDir, 'project')
    writeFileSync(join(workProject, 'README.md'), '# Demo Repo\nline 2 updated\nline 3 added\n')
    const bigUntracked = Array.from({ length: 4000 }, (_, i) => `export const line_${i} = ${i};`).join('\n')
    writeFileSync(join(workProject, 'big-new.ts'), bigUntracked)

    const tracked = await inspectTicketFileDiff({
      workspace: wsDir,
      projectDir: repoDir,
      mode: 'worktree',
      filePath: 'README.md',
    })
    expect(tracked.available).toBe(true)
    expect(tracked.diff).toContain('+line 2 updated')

    const untracked = await inspectTicketFileDiff({
      workspace: wsDir,
      projectDir: repoDir,
      mode: 'worktree',
      filePath: 'big-new.ts',
    })
    expect(untracked.available).toBe(true)
    expect(untracked.truncated).toBe(false)
    expect(untracked.diff).toContain('+export const line_3999 = 3999;')

    const unsafe = await inspectTicketFileDiff({
      workspace: wsDir,
      projectDir: repoDir,
      mode: 'worktree',
      filePath: '../outside.txt',
    })
    expect(unsafe.available).toBe(false)
  }, 15_000)

  it('TicketReviewStore 支持评论线程化回复、编辑、按 threadId 整串解决/重开与单条删除', () => {
    const db = new DatabaseSync(':memory:')
    const reviews = new TicketReviewStore(db)

    const root = reviews.addComment({
      ticketId: 'tk_1',
      file: 'src/app.ts',
      line: 42,
      commitSha: 'abc12345',
      treeFingerprint: 'fp1',
      comment: '这里缺少空值判断',
      side: 'new',
      author: 'human',
    })
    expect(root.threadId).toBe(root.id)

    const reply = reviews.addComment({
      ticketId: 'tk_1',
      file: 'src/app.ts',
      line: 42,
      commitSha: 'abc12345',
      treeFingerprint: 'fp1',
      comment: '收到，补上 optional chaining',
      parentId: root.id,
      author: 'agent',
    })
    expect(reply.threadId).toBe(root.id)
    expect(reply.parentId).toBe(root.id)
    expect(reply.author).toBe('agent')

    const edited = reviews.updateComment('tk_1', root.id, '这里缺少空值与边界长度判断')
    expect(edited?.comment).toBe('这里缺少空值与边界长度判断')

    // 按根 threadId 一键解决整串线程
    expect(reviews.resolveComments('tk_1', [root.threadId!])).toBe(2)
    expect(reviews.listComments('tk_1').every(c => c.status === 'resolved')).toBe(true)

    // 重新打开整串线程
    expect(reviews.reopenComments('tk_1', [root.threadId!])).toBe(2)
    expect(reviews.listComments('tk_1').every(c => c.status === 'open')).toBe(true)

    expect(reviews.deleteComment('tk_1', reply.id)).toBe(true)
    expect(reviews.listComments('tk_1')).toHaveLength(1)
  })
})

describe('C-1 三级预算账本归因与官方 CLI Token 费用估算', () => {
  it('Ledger 准确记录 missionId 与 billingMode，支持跨工单 missionTotals 聚合与计费通道分组', () => {
    const now = new Date('2026-12-12T10:00:00.000Z')
    const ledger = new Ledger(new DatabaseSync(':memory:'), { now: () => now })

    ledger.record({
      at: now.toISOString(),
      ticketId: 'tk_m1_a',
      missionId: 'ms_1',
      billingMode: 'gateway',
      provider: 'default',
      model: 'deepseek-v4.1-flash',
      status: 200,
      promptHit: 1000,
      promptMiss: 500,
      completion: 300,
      costUsd: 0.4,
      latencyMs: 320,
    })
    ledger.record({
      at: now.toISOString(),
      ticketId: 'tk_m1_b',
      billingMode: 'official_estimated',
      provider: 'claude-code',
      model: 'claude-sonnet-5-5',
      status: 200,
      promptHit: 2000,
      promptMiss: 1000,
      completion: 800,
      costUsd: 0.6,
      latencyMs: 900,
    })

    // 同时覆盖显式 mission_id 与节点关联 ticketIds
    expect(ledger.missionTotals('ms_1', ['tk_m1_a', 'tk_m1_b']).usd).toBeCloseTo(1.0, 6)
    expect(ledger.breakdownByBillingMode('today')).toEqual([
      { billingMode: 'official_estimated', usd: 0.6, calls: 1 },
      { billingMode: 'gateway', usd: 0.4, calls: 1 },
    ])
    expect(ledger.calls({ limit: 2 })[0]).toMatchObject({
      ticketId: 'tk_m1_b',
      billingMode: 'official_estimated',
    })
  })

  it('estimateOfficialCliCostUsd 按模型档位对未上报费用的官方 CLI Token 进行合理估算', () => {
    const opusUsd = estimateOfficialCliCostUsd('claude-opus-5-5', {
      inputTokens: 100_000,
      cachedTokens: 200_000,
      outputTokens: 20_000,
    })
    const haikuUsd = estimateOfficialCliCostUsd('claude-haiku-5-5', {
      inputTokens: 100_000,
      cachedTokens: 200_000,
      outputTokens: 20_000,
    })
    expect(opusUsd).toBeGreaterThan(haikuUsd)
    expect(haikuUsd).toBeGreaterThan(0)
    expect(estimateOfficialCliCostUsd('claude-sonnet-5-5', undefined)).toBe(0)
  })
})

describe('C-3 DAG 中间态人工接管（修改节点 / 产物覆写放行 / 热插门禁与乐观锁）', () => {
  it('支持在计划运行/失败中途修改待运行节点、人工覆写失败节点产物直接放行下游、热插审批门禁及费用回填', async () => {
    const db = new DatabaseSync(':memory:')
    const store = new MissionStore(db)
    const events = new EventLog(db)
    const dispatched: Array<{ ticketId: string; text: string; runner?: unknown }> = []
    let seq = 0

    const missions = new MissionService({
      store,
      events,
      dispatchTicket: async input => {
        seq += 1
        const ticketId = `tk_dag_${seq}`
        dispatched.push({ ticketId, text: input.text, runner: input.runner })
        return { ticketId, triggerId: `tr_${seq}` }
      },
    })

    const plugin = createMissionsPlugin({
      missions,
      getTicketInfo: ticketId => ({
        runnerId: 'claude-code',
        ticketStatus: 'running',
        costUsd: ticketId === 'tk_dag_1' ? 0.35 : 0.15,
      }),
      getMissionCostUsd: (_id, ticketIds) => ticketIds.length * 0.35,
    })

    const created = await missions.create({
      title: 'A+C 升级流水线',
      goal: '验证中间态接管不重跑上游',
      autoStart: true,
      nodes: [
        { key: 'step1', title: '上游生成', kind: 'ticket', prompt: '执行上游构建', config: { runnerId: 'claude-code' } },
        { key: 'step2', title: '下游集成', kind: 'ticket', prompt: '原始下游提示词', dependsOn: ['step1'], config: { runnerId: 'codex' } },
      ],
    })
    expect(dispatched).toHaveLength(1)

    // 1. 运行中的节点拒绝直接 PATCH 修改
    const rejectRunning = await invokeMissionRoute(plugin, events, 'PATCH', `/missions/${created.id}/nodes/step1`, {
      prompt: '强改运行中节点',
    })
    expect(rejectRunning.status).toBe(400)

    // 2. 修改尚未运行的下游节点 step2（带 planVersion 乐观锁）
    const patchStep2 = await invokeMissionRoute(plugin, events, 'PATCH', `/missions/${created.id}/nodes/step2`, {
      title: '下游集成（已调优）',
      prompt: '更新后的下游提示词',
      runnerId: 'agy',
      model: 'gemini-3-pro',
      planVersion: created.planVersion,
    })
    expect(patchStep2.status).toBe(200)
    expect(patchStep2.body.item.costUsd).toBeCloseTo(0.35, 5)
    const updatedStep2 = patchStep2.body.item.nodes.find((n: any) => n.key === 'step2')
    expect(updatedStep2.title).toBe('下游集成（已调优）')
    expect(updatedStep2.prompt).toBe('更新后的下游提示词')
    expect(updatedStep2.config.runnerId).toBe('agy')

    // 乐观锁版本号不匹配时拒绝修改
    const stalePatch = await invokeMissionRoute(plugin, events, 'PATCH', `/missions/${created.id}/nodes/step2`, {
      prompt: '过期版本写入',
      planVersion: 999,
    })
    expect(stalePatch.status).toBe(400)
    expect(stalePatch.body.message).toContain('版本冲突')

    // 3. 在 step1 与 step2 之间热插入一个人工审批节点 gate_mid，自动接管 step2 的前置依赖
    const insertRes = await invokeMissionRoute(plugin, events, 'POST', `/missions/${created.id}/nodes/insert`, {
      afterNodeKey: 'step1',
      key: 'gate_mid',
      title: '中途人工核验',
      kind: 'approval',
      prompt: '请核对上游产物',
      rewireDependents: true,
      planVersion: created.planVersion,
    })
    expect(insertRes.status).toBe(200)
    expect(insertRes.body.item.planVersion).toBe(created.planVersion + 1)
    const rewiredStep2 = insertRes.body.item.nodes.find((n: any) => n.key === 'step2')
    expect(rewiredStep2.dependsOn).toEqual(['gate_mid'])

    // 4. 模拟上游工单失败，然后通过 override-output 人工覆写产物并直接放行到 gate_mid（不重跑 step1）
    await missions.onTicketEnded('tk_dag_1', 'failed', '编译偶发网络超时')
    expect(missions.get(created.id)?.status).toBe('failed')

    const overrideRes = await invokeMissionRoute(
      plugin,
      events,
      'POST',
      `/missions/${created.id}/nodes/step1/override-output`,
      {
        outputSummary: '人工本地补齐构建产物并通过验证',
        artifacts: ['dist/bundle.js'],
        resumeMission: true,
        planVersion: insertRes.body.item.planVersion,
      },
    )
    expect(overrideRes.status).toBe(200)
    expect(overrideRes.body.item.status).toBe('running')
    // step1 未被重跑（dispatched 仍为 1），且新热插的 gate_mid 已进入 waiting_approval
    expect(dispatched).toHaveLength(1)
    const gateNode = overrideRes.body.item.nodes.find((n: any) => n.key === 'gate_mid')
    expect(gateNode.status).toBe('waiting_approval')

    // 批准热插门禁后，step2 以修改后的 agy 引擎与新提示词自动派发，且携带覆写的 artifacts
    await missions.approveNode(created.id, 'gate_mid', {
      actorId: 'web:admin',
      planVersion: overrideRes.body.item.planVersion,
    })
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1]?.text).toContain('更新后的下游提示词')
    expect(dispatched[1]?.text).toContain('dist/bundle.js')
    expect(dispatched[1]?.runner).toMatchObject({ runnerId: 'agy', model: 'gemini-3-pro' })
  })
})
