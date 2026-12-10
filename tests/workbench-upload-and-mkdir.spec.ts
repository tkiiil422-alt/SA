/**
 * 多引擎工作台真实文件/图片上传落盘 + 宿主机自定义目录安全新建回归测试。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createSafeSubdir } from '../src/shared/path-guard.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []
const servers: Array<() => Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (servers.length > 0) {
    try { await servers.pop()!() } catch { /* ignore */ }
  }
  while (dbs.length > 0) {
    try { dbs.pop()!.close() } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('createSafeSubdir (path-guard)', () => {
  it('creates safe subdirectories, rejects duplicates, path traversal and protected folders', () => {
    const root = makeTempDir('sa-mkdir-')
    const homeDir = join(root, 'home')
    const stateDir = join(homeDir, 'superagent-state')
    const workspaceRoot = join(homeDir, 'workspaces')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
    const opts = { homeDir, stateDir, workspaceRoot }

    // 允许在 $HOME 下新建项目子目录且新建结果可直接挂载选中
    const ok = createSafeSubdir(homeDir, 'my-new-app', opts)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.created.name).toBe('my-new-app')
      expect(ok.created.canSelect).toBe(true)
      expect(existsSync(ok.created.path)).toBe(true)
    }

    // 重复创建应返回 exists
    const dup = createSafeSubdir(homeDir, 'my-new-app', opts)
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.code).toBe('exists')

    // 拦截路径穿越、多级路径与敏感目录名
    for (const bad of ['../escape', 'a/b', 'a\\b', '.ssh', 'vault.json', '   ']) {
      const r = createSafeSubdir(homeDir, bad, opts)
      expect(r.ok).toBe(false)
    }

    // 禁止在 SA_STATE_DIR 内建目录
    const inState = createSafeSubdir(stateDir, 'sub', opts)
    expect(inState.ok).toBe(false)
    if (!inState.ok) expect(inState.code).toBe('forbidden')
  })
})

describe('Admin API: POST /api/system/dirs & POST /api/workbench/attachments', () => {
  it('supports creating host dirs, uploading real images/files into ticket workspaces and staging for new tickets', async () => {
    const root = makeTempDir('sa-wb-upload-')
    const stateDir = join(root, 'state')
    const homeDir = join(root, 'home')
    const wsRoot = join(root, 'workspaces')
    const existingWs = join(wsRoot, 'tk_existing')
    const createdWs = join(wsRoot, 'tk_created')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(existingWs, { recursive: true })
    mkdirSync(createdWs, { recursive: true })

    const db = new DatabaseSync(join(stateDir, 'admin.sqlite'))
    dbs.push(db)
    const auth = new AdminAuth({ stateDir, env: { SA_ADMIN_PASSWORD: 'test-upload-password-123' } })
    auth.init()
    const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
    const events = new EventLog(db)
    const ledger = new Ledger(db)

    let capturedRunner: Record<string, unknown> | undefined
    const fakeHost = {
      info: () => ({
        version: '0.1.0',
        uptimeSec: 10,
        startedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        stateDir,
        configPath: '',
        gatewayUrl: '',
        mcpUrl: '',
      }),
      ticket: (id: string) => (id === 'tk_existing' || id === 'tk_created'
        ? { id, title: '测试工单', status: 'open', stage: { stage: 'working' }, needsPerson: false }
        : undefined),
      workspaceRoot: (id: string) => (id === 'tk_existing' ? existingWs : id === 'tk_created' ? createdWs : undefined),
      createTicket: async (_text: string, _m?: string, _s?: string[], _p?: string, _c?: boolean, _g?: unknown, _pm?: unknown, runner?: Record<string, unknown>) => {
        capturedRunner = runner
        return { ticketId: 'tk_created', triggerId: 'tr_1', threadId: 'th_1', threadKey: 'cli:th_1' }
      },
    } as unknown as AdminHost

    const prevHome = process.env.HOME
    const prevWs = process.env.SA_WORKSPACE_ROOT
    process.env.HOME = homeDir
    process.env.SA_WORKSPACE_ROOT = wsRoot

    try {
      const api = createAdminApi({ auth, options, host: fakeHost, ledger, events })
      const srv = createServer(async (req, res) => {
        const handled = await api(req, res)
        if (!handled) { res.statusCode = 404; res.end('not found') }
      })
      await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
      servers.push(() => new Promise(resolve => srv.close(() => resolve())))
      const port = (srv.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}`

      const loginRes = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify({ password: 'test-upload-password-123' }),
      })
      expect(loginRes.status).toBe(200)
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

      // 1. POST /api/system/dirs 新建目录、重复拦截与非法名拦截
      const mkdirRes = await fetch(`${base}/api/system/dirs`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify({ parent: homeDir, name: 'demo-proj' }),
      })
      expect(mkdirRes.status).toBe(200)
      const mkdirJson = await mkdirRes.json() as { ok: boolean; dir: { name: string; path: string; canSelect: boolean } }
      expect(mkdirJson.ok).toBe(true)
      expect(mkdirJson.dir.name).toBe('demo-proj')
      expect(mkdirJson.dir.canSelect).toBe(true)
      expect(existsSync(mkdirJson.dir.path)).toBe(true)

      const dupRes = await fetch(`${base}/api/system/dirs`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify({ parent: homeDir, name: 'demo-proj' }),
      })
      expect(dupRes.status).toBe(409)

      const badRes = await fetch(`${base}/api/system/dirs`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify({ parent: homeDir, name: '../outside' }),
      })
      expect(badRes.status).toBe(400)

      // 2. 已有工单直接上传 PNG 二进制图片 -> 真实写入 <ws>/uploads/image.png，同名自动去重 image_2.png
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
      const up1 = await fetch(`${base}/api/workbench/attachments?ticketId=tk_existing&name=image.png&mime=image%2Fpng`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-sa-request': '1' },
        body: pngBytes,
      })
      expect(up1.status).toBe(200)
      const up1Json = await up1.json() as Record<string, any>
      expect(up1Json.ok).toBe(true)
      expect(up1Json.staged).toBe(false)
      expect(up1Json.isImage).toBe(true)
      expect(up1Json.savedName).toBe('image.png')
      expect(up1Json.workspaceRelPath).toBe('uploads/image.png')
      expect(up1Json.containerPath).toBe('/workspace/uploads/image.png')
      expect(readFileSync(join(existingWs, 'uploads', 'image.png')).equals(pngBytes)).toBe(true)

      const up2 = await fetch(`${base}/api/workbench/attachments?ticketId=tk_existing&name=image.png&mime=image%2Fpng`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-sa-request': '1' },
        body: pngBytes,
      })
      expect(up2.status).toBe(200)
      const up2Json = await up2.json() as Record<string, any>
      expect(up2Json.savedName).toBe('image_2.png')
      expect(existsSync(join(existingWs, 'uploads', 'image_2.png'))).toBe(true)

      // 3. 新建对话暂存上传 -> 可预览 -> 提交 POST /api/tickets(attachmentStageIds) 自动物化至新工单工作区 uploads/
      const pdfBytes = Buffer.from('%PDF-1.7\nhello-workbench-binary')
      const stagedRes = await fetch(`${base}/api/workbench/attachments?name=spec.pdf&mime=application%2Fpdf`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-sa-request': '1' },
        body: pdfBytes,
      })
      expect(stagedRes.status).toBe(200)
      const stagedJson = await stagedRes.json() as Record<string, any>
      expect(stagedJson.staged).toBe(true)
      expect(stagedJson.stageId).toMatch(/^wbatt_[a-f0-9]{16}$/)

      const previewRes = await fetch(`${base}/${stagedJson.previewUrl}`, { headers: { cookie } })
      expect(previewRes.status).toBe(200)
      expect(Buffer.from(await previewRes.arrayBuffer()).equals(pdfBytes)).toBe(true)

      const createRes = await fetch(`${base}/api/tickets`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify({
          text: '请分析上传的 PDF 规格文件',
          runnerId: 'claude-code',
          attachmentStageIds: [stagedJson.stageId],
        }),
      })
      expect(createRes.status).toBe(200)
      expect(capturedRunner?.attachmentStageIds).toEqual([stagedJson.stageId])
      expect(readFileSync(join(createdWs, 'uploads', 'spec.pdf')).equals(pdfBytes)).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
      if (prevWs === undefined) delete process.env.SA_WORKSPACE_ROOT; else process.env.SA_WORKSPACE_ROOT = prevWs
    }
  })
})
