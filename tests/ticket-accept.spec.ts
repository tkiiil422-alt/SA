import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdminAuth } from '../src/admin/auth.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { projectRunRecord } from '../src/admin/project-run-records.ts'
import { ContractStore } from '../src/contracts/store.ts'
import { GoalService, resolveGoal } from '../src/goal/service.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const dbs: DatabaseSync[] = []
const dirs: string[] = []
afterEach(() => {
  while (dbs.length) dbs.pop()?.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const defaults = { maxRounds: 6, maxUsd: 6, maxHours: 1, commandTimeoutSec: 5, judge: null }
const gitVer = 'git:abcdef123456'

describe('工单一键人工验收与 AI 自动验收 (Stage 6)', () => {
  it('digestPattern 接受 git:<sha> 与 sha256:<64hex>，拒绝伪造 runner:codex', async () => {
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const goals = new GoalService({
      db,
      ticket: id => ({ triggerId: `tr_${id}`, ended: true, waitsForPerson: false, undelivered: 0 }),
      spend: () => 0,
      settings: () => defaults,
      run: async (_id, cmd) => ({ command: cmd, code: 0, ms: 2, tail: 'ok' }),
      artifactVersion: () => gitVer,
      judge: async () => ({ ok: true, verdict: { met: true, evidence: ['ok'], missing: [], summary: '通过' } }),
      report: () => undefined,
    })
    goals.set('t1', resolveGoal({ text: '验证 git 版本摘要', criteria: ['校验产物'], requireEvidence: true }, defaults))

    goals.recordEvidence('t1', {
      kind: 'data', criterionId: 'c1', runId: 'r_fake', artifactVersion: 'runner:codex', passed: true, summary: '伪造',
    }, { source: 'verifier', attemptId: goals.evidenceAttempt('t1'), artifactDigest: 'runner:codex' })
    expect(goals.buildReceipt('t1', { deliverables: [] }).criteria[0]?.status).toBe('pending')

    const accepted = await goals.acceptManually('t1', { note: '' })
    expect(accepted.ok).toBe(true)
    const receipt = goals.buildReceipt('t1', { deliverables: [] })
    expect(receipt.status).toBe('verified')
    expect(receipt.criteria[0]?.status).toBe('passed')
    expect(receipt.evidences.some(e => e.artifactVersion === gitVer)).toBe(true)
  })

  it('HTTP POST /api/tickets/:id/accept 支持无备注一键人工验收与 AI 自动验收通过/未通过，并同步项目记录状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-accept-'))
    dirs.push(dir)
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const contracts = new ContractStore(db)
    const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'test-password' } })
    auth.init()

    let aiMet = true
    const goals = new GoalService({
      db,
      ticket: id => ({ triggerId: `tr_${id}`, ended: true, waitsForPerson: false, undelivered: 0 }),
      spend: () => 0,
      settings: () => defaults,
      run: async (_id, cmd) => ({ command: cmd, code: 0, ms: 2, tail: 'ok' }),
      artifactVersion: () => gitVer,
      judge: async () => ({
        ok: true,
        verdict: aiMet
          ? { met: true, evidence: ['检查了核心产物与测试输出'], missing: [], summary: '满足全部需求' }
          : { met: false, evidence: [], missing: ['缺少核心配置文件 config.json'], summary: '交付物不完整' },
      }),
      report: () => undefined,
    })

    contracts.save({
      targetKind: 'ticket',
      targetId: 'tk_man',
      goal: '修复登录页样式',
      criteria: [{ id: 'c1', text: '页面无错位', required: true }],
    })

    const fakeTicket = (id: string) => ({
      id,
      title: `工单 ${id}`,
      status: 'ended' as const,
      outcome: 'completed' as const,
      prompt: { text: '完成功能并核对产物', at: '2026-12-10T07:00:00.000Z' },
      reports: [{ id: 'a1', assignmentId: 'a1', state: 'ready', summary: '已完成全部修改', at: '2026-12-10T07:05:00.000Z' }],
    })

    const api = createAdminApi({
      host: {
        ticket: (id: string) => (id === 'tk_man' || id === 'tk_ai' ? fakeTicket(id) : undefined),
        deliverables: () => [{ path: 'output/result.md', size: 120, kind: 'doc' }],
      } as never,
      auth,
      options,
      ledger,
      events,
      goals,
      contracts,
      cliToken: 'tok-accept',
    })
    const srv = createServer((req, res) => { void api(req, res) })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))

    try {
      const port = (srv.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}/api/`
      const hdrs = { authorization: 'Bearer tok-accept', 'content-type': 'application/json' }

      // 1. 无备注一键人工验收成功（无预先设定的 Goal 也能完成）
      const manRes = await fetch(`${base}tickets/tk_man/accept`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ mode: 'manual' }),
      })
      expect(manRes.status).toBe(200)
      const manJson = await manRes.json() as {
        ok: boolean; met: boolean; receipt: { status: string; criteria: { status: string }[] }
      }
      expect(manJson.ok).toBe(true)
      expect(manJson.met).toBe(true)
      expect(manJson.receipt.status).toBe('verified')
      expect(manJson.receipt.criteria[0]?.status).toBe('passed')

      const manRow = projectRunRecord({
        ticketId: 'tk_man',
        title: '修复登录页样式',
        dispatchedAt: '2026-12-10T07:00:00.000Z',
        endedAt: '2026-12-10T07:06:00.000Z',
        stage: { stage: 'ended' },
        outcome: 'completed',
        runnerId: 'pi',
        costUsd: 0.12,
      }, goals)
      expect(manRow.status).toBe('completed')
      expect(manRow.statusLabel).toBe('已验收')
      expect(manRow.acceptanceMode).toBe('manual')
      expect(manRow.canAccept).toBeUndefined()

      // 2. AI 自动验收未通过 -> 不得放行成 verified
      aiMet = false
      const aiFail = await fetch(`${base}tickets/tk_ai/accept`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ mode: 'ai' }),
      }).then(r => r.json()) as { ok: boolean; met: boolean; receipt: { status: string; pendingItems: string[] } }
      expect(aiFail.ok).toBe(true)
      expect(aiFail.met).toBe(false)
      expect(aiFail.receipt.status).not.toBe('verified')
      expect(aiFail.receipt.pendingItems.join('\n')).toContain('config.json')

      // 3. AI 自动验收通过 -> receipt verified + projectRunRecord completed
      aiMet = true
      const aiPass = await fetch(`${base}tickets/tk_ai/accept`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ mode: 'ai', criteria: '检查文件是否完整' }),
      }).then(r => r.json()) as { ok: boolean; met: boolean; receipt: { status: string } }
      expect(aiPass.ok).toBe(true)
      expect(aiPass.met).toBe(true)
      expect(aiPass.receipt.status).toBe('verified')

      const aiRow = projectRunRecord({
        ticketId: 'tk_ai',
        title: 'AI 验收任务',
        dispatchedAt: '2026-12-10T07:00:00.000Z',
        endedAt: '2026-12-10T07:06:00.000Z',
        stage: { stage: 'ended' },
        outcome: 'completed',
        runnerId: 'codex',
      }, goals)
      expect(aiRow.status).toBe('completed')
      expect(aiRow.acceptanceMode).toBe('ai')
      expect(aiRow.runnerLabel).toBe('Codex')
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  })
})
