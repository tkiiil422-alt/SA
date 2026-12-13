import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { GoalService, resolveGoal } from '../src/goal/service.ts'
import { DirectorActionPrechecker, isReadOnlyUnpackedAction } from '../src/director/precheck.ts'
import { DirectorStore } from '../src/director/store.ts'
import type { AdminHost } from '../src/admin/host.ts'

const dbs: DatabaseSync[] = []
afterEach(() => { for (const db of dbs.splice(0)) db.close() })
const defaults = { maxRounds: 6, maxUsd: 6, maxHours: 1, commandTimeoutSec: 5, judge: null }
const ready = { state: 'ready', summary: '测试和交付已经完成' } as const
const digest = 'sha256:' + 'a'.repeat(64)
const spec = resolveGoal({ text: '验收当前版本', criteria: ['核对金额'], requireEvidence: true }, defaults)

function setup() {
  const db = new DatabaseSync(':memory:')
  dbs.push(db)
  let version = digest
  const svc = new GoalService({
    db,
    ticket: id => ({ triggerId: 'trigger_' + id, ended: false, waitsForPerson: false, undelivered: 0 }),
    spend: () => 0,
    settings: () => defaults,
    run: async (_id, command) => ({ command, code: 0, ms: 3, tail: 'ok' }),
    artifactVersion: () => version,
    judge: async () => ({ ok: true, verdict: { met: true, evidence: ['已经完成了'], missing: [], summary: '通过' } }),
    report: () => undefined,
  })
  svc.set('t1', spec)
  return { db, svc, change: () => { version = 'sha256:' + 'b'.repeat(64) } }
}
const data = { kind: 'data', criterionId: 'c1', runId: 'run_1', artifactVersion: digest, passed: true, summary: '核对 6 项金额' } as const

describe('按任务、检验项、尝试与产物版本验收', () => {
  it('CLI 返回 ok、手工文本与模型自证均不能代替硬验收', async () => {
    const { svc } = setup()
    svc.recordEvidence('t1', { ...data, kind: 'command', artifactVersion: 'runner:codex' })
    svc.recordEvidence('t1', data)
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    expect(svc.buildReceipt('t1', { deliverables: [] }).criteria[0]?.status).toBe('pending')
    expect(svc.listEvidences('t1')).toHaveLength(2)
  })

  it('明确要求证据时裁判文字不足；未设置硬条件的润色和真实宿主命令仍可正常通过', async () => {
    const { svc } = setup()
    svc.set('t1', resolveGoal({ text: '完成验收', requireEvidence: true }, defaults))
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    svc.set('t1', resolveGoal({ text: '语气更温和' }, defaults))
    expect((await svc.gate('t1', ready)).action).toBe('pass')
    svc.set('t1', resolveGoal({ text: '运行验证', commands: ['check'], mode: 'commands' }, defaults))
    expect((await svc.gate('t1', ready)).action).toBe('pass')
  })

  it('上轮迟到结果、重设同名目标和不同产物不得沿用，只有本轮同版的验证器可通过', async () => {
    const { svc, change } = setup()
    const previous = svc.evidenceAttempt('t1')
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    svc.recordEvidence('t1', data, { source: 'verifier', attemptId: previous, artifactDigest: digest })
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    svc.set('t1', spec)
    svc.recordEvidence('t1', data, { source: 'verifier', attemptId: previous, artifactDigest: digest })
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    svc.recordEvidence('t1', data, { source: 'verifier', attemptId: svc.evidenceAttempt('t1'), artifactDigest: digest })
    change()
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    const updated = 'sha256:' + 'b'.repeat(64)
    svc.recordEvidence('t1', { ...data, artifactVersion: updated }, { source: 'verifier', attemptId: svc.evidenceAttempt('t1'), artifactDigest: updated })
    expect((await svc.gate('t1', ready)).action).toBe('pass')
    expect(svc.buildReceipt('t1', { deliverables: [] }).status).toBe('verified')
  })

  it('执行器重试或验收执行中产物版本变化，旧证据不再生效', async () => {
    const { svc, change } = setup()
    const old = svc.evidenceAttempt('t1')
    svc.beginEvidenceAttempt('t1')
    svc.recordEvidence('t1', data, { source: 'verifier', attemptId: old, artifactDigest: digest })
    expect((await svc.gate('t1', ready)).action).toBe('replace')
    svc.set('t1', resolveGoal({ text: '执行校验', commands: ['check'], mode: 'commands' }, defaults))
    const gate = svc.gate('t1', ready)
    change()
    expect((await gate).action).not.toBe('pass')
    expect(svc.view('t1')?.status).toBe('active')
  })

  it('同版之外的证据不显示为已验收，未执行的条件保持待验证', async () => {
    const { svc, change } = setup()
    svc.recordEvidence('t1', data, { source: 'verifier', attemptId: svc.evidenceAttempt('t1'), artifactDigest: digest })
    expect((await svc.gate('t1', ready)).action).toBe('pass')
    change()
    expect(svc.buildReceipt('t1', { deliverables: [] }).status).not.toBe('verified')
    expect(svc.buildReceipt('t1', { deliverables: [], contractCriteria: [{ id: 'new', text: '未运行', required: true }] }).criteria[0]?.status).toBe('pending')
  })
})

describe('动作回执与只读别名', () => {
  it('明确的查询别名可只读；任意 MCP 调用、写文件及未登记工具不可只读', () => {
    for (const name of ['project_files', 'project_read_file', 'ticket_files', 'mcp_list_tools', 'task_route', 'runner_models', 'workbench_fleet', 'system_issues_list']) {
      expect(isReadOnlyUnpackedAction(name), name).toBe(true)
    }
    for (const name of ['mcp_call_tool', 'project_write_file', 'unknown', 'project_snapshot_diff', 'system_issue_report']) {
      expect(isReadOnlyUnpackedAction(name), name).toBe(false)
    }
  })

  it('假回执、错版和超时不当作既成事实；超时也不盲重试', () => {
    const { db } = setup()
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'owner')
    const deps = { store, host: {} as AdminHost }
    const pre = new DirectorActionPrechecker()
    const input = { toolName: 'sync_mock', args: { version: 'v8' }, session, deps }
    const { descriptor } = pre.evaluate(input)
    const record = (ok: boolean, output: string) => pre.recordOutcome(session.id, input.toolName, input.args, descriptor, ok, output)
    for (const falseReceipt of ['{"alreadyEffective":false}', '{"ok":false,"receiptId":"r1"}', '{"publishedVersion":"v7"}', '{"ok":true,"receiptId":""}']) {
      record(true, falseReceipt)
      expect(pre.evaluate(input).kind).not.toBe('already_effective')
    }
    record(false, '{"error":"ETIMEDOUT"}')
    expect(pre.evaluate({ ...input, bypassConfirm: true }).kind).toBe('block')
    record(true, '{"ok":true,"receiptId":"r1","publishedVersion":"v8"}')
    expect(pre.evaluate(input).kind).toBe('already_effective')
  })

  it('批准时项目、工单或版本丢失、漂移均不执行', () => {
    const { db } = setup()
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'owner')
    const deps = { store, host: {} as AdminHost }
    const pre = new DirectorActionPrechecker()
    for (const args of [{ projectId: 'p_b', ticketId: 't1', version: 'v8' }, { projectId: 'p_a', ticketId: 't2', version: 'v8' }, { projectId: 'p_a', ticketId: 't1' }]) {
      expect(pre.evaluate({ session, deps, args, toolName: 'release_mock', bypassConfirm: true,
        approvedMeta: { projectId: 'p_a', ticketId: 't1', targetVersion: 'v8' } })).toMatchObject({ kind: 'block', code: 'STALE_APPROVAL_VERSION_CHANGED' })
    }
  })
})
