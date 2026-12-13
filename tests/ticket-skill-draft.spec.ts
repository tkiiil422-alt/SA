import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'

const fakePi = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url))
type Draft = { name: string; content: string; revision: number; proof: string }
let rt: Runtime | undefined
let stateDir = ''
const oldBackup = process.env.SA_BACKUP_DIR
afterEach(async () => {
  await rt?.stop()
  rt = undefined
  if (oldBackup === undefined) delete process.env.SA_BACKUP_DIR
  else process.env.SA_BACKUP_DIR = oldBackup
  if (stateDir) rmSync(stateDir, { recursive: true, force: true })
  stateDir = ''
})
async function start() {
  stateDir = mkdtempSync(join(tmpdir(), 'sa-draft-'))
  process.env.SA_BACKUP_DIR = join(stateDir, 'backups-test')
  const runtime = await createRuntime(parseConfig({
    stateDir, operatorId: 'operator', maxSlots: 2,
    launcher: { command: process.execPath, args: [fakePi], env: { FAKE_PI_REPORT_READY: '1', FAKE_PI_RUN_MS: '30' } },
    policy: { policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } }, eval: { mode: 'auto' } },
  }))
  rt = runtime
  const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-sa-request': '1' }
  const task = async () => {
    const id = (await runtime.ask('核对私人项目样例 private-source-marker')).ticketId!
    const end = Date.now() + 7000
    while (Date.now() < end && runtime.ticket(id)?.status !== 'ended') await new Promise(r => setTimeout(r, 30))
    expect(runtime.ticket(id)?.status).toBe('ended')
    return id
  }
  const request = (id: string, value?: unknown) => fetch(runtime.adminUrl + '/api/tickets/' + id + '/skill-draft',
    { headers, ...(value ? { method: 'PUT', body: JSON.stringify(value) } : {}) })
  const digest = 'sha256:' + 'a'.repeat(64)
  const check = { kind: 'data' as const, criterionId: 'c1', runId: 'private-run-marker', artifactVersion: digest, passed: true,
    summary: 'private-summary-marker', detail: 'private-detail-marker' }
  let current = digest
  const verify = (id: string, passed = true) => runtime.goals.recordEvidence(id, { ...check, passed },
    { source: 'verifier', attemptId: runtime.goals.evidenceAttempt(id), artifactDigest: digest, recheck: () => current })
  return { runtime, request, task, verify, check, change: () => { current = 'sha256:' + 'b'.repeat(64) } }
}

describe('验收回执 → 隔离的技能草稿（真实管理 API、模拟执行器）', () => {
  it('独立证明前不开放；不复制工单原文或证据；保存后不进技能、执行器、计划，旧版本写入会冲突', async () => {
    const { runtime, task, request, verify, check, change } = await start()
    const id = await task()
    expect((await request('unknown')).status).toBe(404)
    expect((await request(id)).status).toBe(409)
    runtime.goals.recordEvidence(id, check)
    expect((await request(id)).status).toBe(409)
    // An independent check on another condition must not satisfy the contract's required c1.
    runtime.goals.recordEvidence(id, { ...check, criterionId: 'unrelated' }, {
      source: 'verifier', attemptId: runtime.goals.evidenceAttempt(id), artifactDigest: check.artifactVersion,
      recheck: () => check.artifactVersion,
    })
    expect((await request(id)).status).toBe(409)
    verify(id)
    const loaded = await request(id)
    expect(loaded.status).toBe(200)
    const draft = await loaded.json() as Draft
    expect(draft.revision).toBe(0)
    expect(draft.content).toContain('数据')
    expect(JSON.stringify(draft)).not.toContain('private-')
    const rows = () => runtime.skills.db.prepare('SELECT count(*) AS n FROM ticket_skill_drafts').get()?.n
    expect(rows()).toBe(0)
    const body = { ...draft, name: '核对表单', content: draft.content + '\n核对列数。' }
    const saved = await request(id, body)
    expect(saved.status).toBe(200)
    const first = await saved.json() as Draft
    expect(first).toEqual({ ...body, revision: 1 })
    expect(await (await request(id)).json()).toEqual(first)
    expect((await request(id, body)).status).toBe(409)
    expect((await request(id, { ...first, enabled: true })).status).toBe(400)
    expect((await request(id, { ...first, content: 'Authorization: Bearer fake-credential-for-test' })).status).toBe(400)
    expect((await request(id, { ...first, name: '编辑过的草稿' })).status).toBe(200)
    expect(rows()).toBe(1)
    expect(runtime.skills.list({}).total).toBe(0)
    expect(runtime.skills.match('核对表单', 'worker', 5, false)).toEqual([])
    expect(runtime.scheduler.list()).toHaveLength(0)
    change()
    expect((await request(id)).status).toBe(409)
    expect((await request(id, { ...first, revision: 2 })).status).toBe(409)
    runtime.skills.db.prepare('DELETE FROM tickets WHERE id = ?').run(id)
    expect(rows()).toBe(0)
  }, 20000)

  it('两个已验证工单不共用草稿，后到的证据必须重新预览，禁用插件时不开放入口', async () => {
    const { task, request, verify, runtime } = await start()
    const id = await task()
    verify(id)
    const draft = await (await request(id)).json() as Draft
    expect(draft.proof).toBeTruthy()
    const other = await task()
    expect(other).not.toBe(id)
    verify(other)
    expect((await request(other, draft)).status).toBe(409)
    verify(id)
    expect((await request(id, draft)).status).toBe(409)
    await runtime.plugins.setEnabled('memory-skills', false)
    expect((await request(id)).status).toBe(404)
  }, 20000)
})
