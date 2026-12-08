/**
 * R1 工作台检查器「文件」板块后端全链路测试：
 * - `ticketBrowseRoots` 解析优先级（customDir -> directTree -> ws/project -> ws）与同根去重
 * - `GET /api/tickets/:id/files/tree` 单层懒加载、500 项截断、showHidden 与噪音目录标记
 * - `GET /api/tickets/:id/files/content` 文本/超长截断/光栅图片/SVG防XSS/二进制下载
 * - `PUT /api/tickets/:id/files/content` 乐观锁 409 冲突、200KB 上限与 `apiKeyAllowsRoute` 写权限校验
 * - 路径穿越、空字节、软链逃逸、`.ssh`/`.env*`/`vault.*`、`.git/`/`node_modules/` 写入拦截
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdminAuth } from '../src/admin/auth.ts'
import { ApiKeyStore } from '../src/admin/api-keys.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { createRuntimeAdminHost } from '../src/admin/runtime-host.ts'
import { createAdminServer, type AdminServer } from '../src/admin/server.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { Vault } from '../src/admin/vault.ts'
import { defaultSettings } from '../src/config.ts'
import { Engine, threadKey } from '../src/core/index.ts'
import type { Assessor, Candidate, Executor } from '../src/core/index.ts'
import { Effects } from '../src/effects/effects.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { Outbox } from '../src/outbox/outbox.ts'
import { settingsPolicy } from '../src/policy.ts'
import type { ProjectService } from '../src/projects/service.ts'
import { CliSource } from '../src/sources/cli.ts'
import { SqliteRepositories } from '../src/store/sqlite.ts'

const dirs: string[] = []
const repos: SqliteRepositories[] = []
const servers: AdminServer[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const canSymlink = (() => {
  const base = mkdtempSync(join(tmpdir(), 'sa-files-symlink-chk-'))
  try {
    mkdirSync(join(base, 'target'))
    symlinkSync(join(base, 'target'), join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(base, 'target', 'f.txt'), 'ok')
    symlinkSync(join(base, 'target', 'f.txt'), join(base, 'flink.txt'), 'file')
    return true
  } catch {
    return false
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})()

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    try { await srv.close() } catch { /* ignore */ }
  }
  for (const repo of repos.splice(0)) {
    try { repo.close() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

async function setupHarness() {
  const stateDir = makeTempDir('sa-files-state-')
  const workspaceRoot = join(stateDir, 'work')
  const piConfigRoot = join(stateDir, 'pi-config')
  const projectsRoot = makeTempDir('sa-files-projects-')
  const externalProjectsDir = makeTempDir('sa-files-custom-')
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(piConfigRoot, { recursive: true })

  const repo = new SqliteRepositories(':memory:')
  repos.push(repo)
  const effects = new Effects(repo.db)
  const outbox = new Outbox({ db: repo.db, effects })
  const ledger = new Ledger(repo.db)
  const events = new EventLog(repo.db)
  const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
  const vault = new Vault(join(stateDir, 'vault.json'), { env: {} })
  const auth = new AdminAuth({ stateDir })
  const apiKeys = new ApiKeyStore(stateDir)
  const source = new CliSource({ operatorId: 'operator' })
  let currentSettings = defaultSettings('operator')

  const requests: Candidate[] = []
  const assessor: Assessor = { request: c => { requests.push(c) }, release: () => {} }
  const executor: Executor = { start: () => {}, deliver: () => {}, stop: () => {} }
  const engine = new Engine({
    repo,
    scope: source,
    policy: () => settingsPolicy(currentSettings, source),
    assessor,
    executor,
    outbox,
  })

  const prefsMap = new Map<string, { runnerId: string; customDir?: string }>()
  const ticketProjMap = new Map<string, { id: string; name: string; preparing: boolean; mode: 'copy' | 'direct' | 'worktree' }>()

  const mockProjects = {
    root: projectsRoot,
    ticketProject: (ticketId: string) => ticketProjMap.get(ticketId),
  } as unknown as ProjectService

  const ask = async (text: string) => {
    const trigger = source.ask(text)
    if (engine.receive(trigger) === 'stored') engine.evaluateDue()
    const candidate = requests.at(-1)
    if (candidate) {
      engine.decide(candidate.triggers[0]!.id, {
        kind: 'accept',
        title: text,
        scope: 'small',
        reason: 'requested',
        acknowledgement: '收到',
        rules: ['copy'],
        evalId: candidate.evalId,
      })
    }
    const disposition = repo.triggers.disposition(trigger.id)
    const decision = disposition?.decisionId ? repo.decisions.get(disposition.decisionId) : undefined
    const ref = trigger.threads[0]!
    return {
      triggerId: trigger.id,
      threadId: ref.id,
      threadKey: threadKey(ref),
      ...(decision?.ticketId ? { ticketId: decision.ticketId } : {}),
    }
  }

  const host = createRuntimeAdminHost({
    repo,
    engine,
    outbox,
    ledger,
    events,
    options,
    vault,
    projects: mockProjects,
    projectsRoot,
    settings: { get: () => currentSettings, set: n => { currentSettings = n } },
    source,
    ask,
    reply: () => {},
    slots: () => ({ used: 0, max: 4 }),
    startedAt: new Date(),
    version: '0.1.0',
    stateDir,
    workspaceRoot,
    piConfigRoot,
    backupDir: join(stateDir, 'backups'),
    configPath: join(stateDir, 'config.json'),
    gatewayUrl: 'http://127.0.0.1:1',
    mcpUrl: 'http://127.0.0.1:2/mcp',
    modelTest: async () => ({ ok: true, latencyMs: 1, message: 'ok' }),
    discoverModels: async () => ({ ok: true, message: 'ok', models: [] }),
    ticketModel: () => ({ ref: 'default/m', label: 'm', providerName: 'default', source: 'default' }),
    getTicketPrefs: ticket => prefsMap.get(ticket.id),
  })

  const cliToken = 'test-cli-token-r1'
  const api = createAdminApi({
    host,
    auth,
    options,
    ledger,
    events,
    cliToken,
    apiKeys,
    projects: mockProjects,
  })
  const server = createAdminServer({ api, staticHandler: () => false, host: '127.0.0.1', port: 0 })
  const { port } = await server.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  servers.push(server)

  const call = async (method: string, path: string, body?: unknown, token = cliToken) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json', 'x-sa-request': '1' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const buf = Buffer.from(await res.arrayBuffer())
    const ct = res.headers.get('content-type') || ''
    let json: any
    if (ct.includes('application/json')) {
      json = JSON.parse(buf.toString('utf8'))
    }
    return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json }
  }

  return {
    stateDir,
    workspaceRoot,
    projectsRoot,
    externalProjectsDir,
    host,
    apiKeys,
    prefsMap,
    ticketProjMap,
    call,
  }
}

describe('R1 工作台文件检查器后端与路径安全', () => {
  it('ticketBrowseRoots 正确解析 ws / customDir / direct / worktree 优先级并对同根自动去重', async () => {
    const h = await setupHarness()

    // 1. 空白工作区（无 customDir、无 project）：project 回退到 ws，与 workspace 同根自动去重
    const tkWs = (await h.host.createTicket('空白工作区任务')).ticketId!
    mkdirSync(join(h.workspaceRoot, tkWs, 'output'), { recursive: true })
    const rootsWs = h.host.ticketBrowseRoots!(tkWs)!
    expect(rootsWs.availableScopes).toEqual(['project', 'output'])
    expect(rootsWs.roots.project?.path).toBe(rootsWs.roots.output?.path.replace(/[\\/]output$/, ''))
    expect(rootsWs.roots.workspace).toBeUndefined()

    // 2. customDir 模式：project 指向 customDir，保留全部 3 个去重后的作用域
    const tkCustom = (await h.host.createTicket('自定义目录任务')).ticketId!
    const customRepo = join(h.externalProjectsDir, 'my-custom-repo')
    mkdirSync(customRepo, { recursive: true })
    mkdirSync(join(h.workspaceRoot, tkCustom), { recursive: true })
    h.prefsMap.set(tkCustom, { runnerId: 'claude-code', customDir: customRepo })
    const rootsCustom = h.host.ticketBrowseRoots!(tkCustom)!
    expect(rootsCustom.availableScopes).toEqual(['project', 'workspace', 'output'])
    expect(rootsCustom.roots.project?.path).toContain('my-custom-repo')
    expect(rootsCustom.roots.workspace?.path).toContain(tkCustom)

    // 3. direct 模式：project 指向 projectsRoot/<id>/tree
    const tkDirect = (await h.host.createTicket('直改项目原件任务')).ticketId!
    const directTree = join(h.projectsRoot, 'p_direct1', 'tree')
    mkdirSync(directTree, { recursive: true })
    mkdirSync(join(h.workspaceRoot, tkDirect), { recursive: true })
    h.ticketProjMap.set(tkDirect, { id: 'p_direct1', name: '直改项目', preparing: false, mode: 'direct' })
    const rootsDirect = h.host.ticketBrowseRoots!(tkDirect)!
    expect(rootsDirect.availableScopes).toEqual(['project', 'workspace', 'output'])
    expect(rootsDirect.roots.project?.path).toContain('p_direct1')

    // 4. worktree 模式：project 指向 ws/project
    const tkWt = (await h.host.createTicket('Worktree 任务')).ticketId!
    mkdirSync(join(h.workspaceRoot, tkWt, 'project'), { recursive: true })
    h.ticketProjMap.set(tkWt, { id: 'p_wt1', name: '分支项目', preparing: false, mode: 'worktree' })
    const rootsWt = h.host.ticketBrowseRoots!(tkWt)!
    expect(rootsWt.availableScopes).toEqual(['project', 'workspace', 'output'])
    expect(rootsWt.roots.project?.path).toMatch(/project$/)
  })

  it('单层目录树懒加载、showHidden 过滤、500 项截断与噪音目录标记', async () => {
    const h = await setupHarness()
    const tkId = (await h.host.createTicket('目录树测试')).ticketId!
    const projDir = join(h.workspaceRoot, tkId, 'project')
    mkdirSync(join(projDir, 'src', 'nested'), { recursive: true })
    mkdirSync(join(projDir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(projDir, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(projDir, '.ssh'), { recursive: true })
    writeFileSync(join(projDir, 'README.md'), '# hello')
    writeFileSync(join(projDir, '.gitignore'), 'dist\n')
    writeFileSync(join(projDir, '.env'), 'SECRET=1')
    writeFileSync(join(projDir, 'vault.json'), '{}')
    writeFileSync(join(projDir, '.ssh', 'id_rsa'), 'PRIVATE')
    writeFileSync(join(projDir, 'src', 'index.ts'), 'export const x = 1\n')
    writeFileSync(join(projDir, 'src', 'nested', 'deep.ts'), 'export const deep = true\n')
    writeFileSync(join(projDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n')
    writeFileSync(join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')

    // 默认 showHidden=0：单层只返回直接子项，不含 nested/deep.ts，隐藏 .gitignore/.git，绝不暴露 .env/.ssh/vault.*
    const treeRoot = await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project`)
    expect(treeRoot.status).toBe(200)
    const names0 = treeRoot.json.items.map((x: any) => x.name)
    expect(names0).toContain('src')
    expect(names0).toContain('README.md')
    expect(names0).toContain('node_modules')
    expect(names0).not.toContain('deep.ts')
    expect(names0).not.toContain('.gitignore')
    expect(names0).not.toContain('.git')
    expect(names0).not.toContain('.env')
    expect(names0).not.toContain('.ssh')
    expect(names0).not.toContain('vault.json')
    expect(treeRoot.json.items.find((x: any) => x.name === 'node_modules')?.ignored).toBe(true)
    expect(treeRoot.json.items.find((x: any) => x.name === 'src')?.hasChildren).toBe(true)

    // showHidden=1：显示 .gitignore 与 .git（ignored=true），仍严禁暴露 .env/.ssh/vault.json
    const treeHidden = await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project&showHidden=1`)
    const names1 = treeHidden.json.items.map((x: any) => x.name)
    expect(names1).toContain('.gitignore')
    expect(names1).toContain('.git')
    expect(treeHidden.json.items.find((x: any) => x.name === '.git')?.ignored).toBe(true)
    expect(names1).not.toContain('.env')
    expect(names1).not.toContain('.ssh')
    expect(names1).not.toContain('vault.json')

    // 显式展开噪音目录 .git / node_modules 允许只读浏览
    const gitTree = await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project&path=.git`)
    expect(gitTree.status).toBe(200)
    expect(gitTree.json.items.some((x: any) => x.name === 'HEAD')).toBe(true)

    // 单目录超过 500 项截断
    const bigDir = join(projDir, 'many')
    mkdirSync(bigDir, { recursive: true })
    for (let i = 0; i < 520; i += 1) {
      writeFileSync(join(bigDir, `f_${String(i).padStart(3, '0')}.txt`), 'x')
    }
    const manyTree = await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project&path=many`)
    expect(manyTree.status).toBe(200)
    expect(manyTree.json.items).toHaveLength(500)
    expect(manyTree.json.truncated).toBe(true)
  })

  it('文件内容读取：普通文本、>200KB 截断、光栅图 raw、SVG 防 XSS 与二进制下载', async () => {
    const h = await setupHarness()
    const tkId = (await h.host.createTicket('内容读取测试')).ticketId!
    const ws = join(h.workspaceRoot, tkId)
    mkdirSync(ws, { recursive: true })

    writeFileSync(join(ws, 'app.ts'), 'const a: number = 42\n')
    writeFileSync(join(ws, 'large.log'), 'A'.repeat(210 * 1024))
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    writeFileSync(join(ws, 'logo.png'), pngBytes)
    writeFileSync(join(ws, 'xss.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    writeFileSync(join(ws, 'archive.bin'), Buffer.from([0x50, 0x4b, 0x00, 0x01, 0x02, 0x03]))

    // 1. 普通源码文本
    const tsRes = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=app.ts`)
    expect(tsRes.status).toBe(200)
    expect(tsRes.json).toMatchObject({
      ok: true,
      kind: 'text',
      path: 'app.ts',
      language: 'typescript',
      truncated: false,
      content: 'const a: number = 42\n',
    })

    // 2. >200KB 截断并提供 downloadUrl
    const bigRes = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=large.log`)
    expect(bigRes.status).toBe(200)
    expect(bigRes.json.kind).toBe('text')
    expect(bigRes.json.truncated).toBe(true)
    expect(Buffer.byteLength(bigRes.json.content, 'utf8')).toBe(200 * 1024)
    expect(bigRes.json.downloadUrl).toContain('download=1')

    // 3. 光栅图片返回 image + rawUrl，且 raw=1 可取回原图字节
    const pngMeta = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=logo.png`)
    expect(pngMeta.status).toBe(200)
    expect(pngMeta.json).toMatchObject({ ok: true, kind: 'image', mime: 'image/png' })
    const pngRaw = await h.call('GET', `/${pngMeta.json.rawUrl}`)
    expect(pngRaw.status).toBe(200)
    expect(pngRaw.headers.get('content-type')).toBe('image/png')
    expect(pngRaw.buf.equals(pngBytes)).toBe(true)

    // 4. SVG 按纯文本源码查看，且 raw=1 拒绝内联执行脚本
    const svgRes = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=xss.svg`)
    expect(svgRes.status).toBe(200)
    expect(svgRes.json.kind).toBe('text')
    expect(svgRes.json.content).toContain('<script>alert(1)</script>')
    const svgRaw = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=xss.svg&raw=1`)
    expect(svgRaw.status).toBe(415)

    // 5. 二进制文件返回 binary + downloadUrl，支持下载
    const binMeta = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=archive.bin`)
    expect(binMeta.status).toBe(200)
    expect(binMeta.json.kind).toBe('binary')
    const binDl = await h.call('GET', `/${binMeta.json.downloadUrl}`)
    expect(binDl.status).toBe(200)
    expect(binDl.headers.get('content-disposition')).toContain('archive.bin')
  })

  it('硬安全防线：拦截路径穿越、软链逃逸、敏感凭据读写与 .git/node_modules 写入', async () => {
    const h = await setupHarness()
    const tkId = (await h.host.createTicket('安全防线测试')).ticketId!
    const ws = join(h.workspaceRoot, tkId)
    const outside = makeTempDir('sa-files-outside-')
    mkdirSync(join(ws, '.ssh'), { recursive: true })
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(ws, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET')
    writeFileSync(join(ws, '.ssh', 'id_rsa'), 'KEY')
    writeFileSync(join(ws, '.env.local'), 'TOKEN=abc')
    writeFileSync(join(ws, 'vault.json'), '{"k":1}')
    writeFileSync(join(ws, '.git', 'config'), '[core]')
    writeFileSync(join(ws, 'node_modules', 'dep', 'index.js'), 'x')

    // 1. 空字节与 .. 路径穿越拦截
    expect((await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project&path=../escape`)).status).toBe(400)
    expect((await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=a/../../etc/passwd`)).status).toBe(400)
    expect((await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=a%00b.txt`)).status).toBe(400)
    expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: '../escape.txt', content: 'x' })).status).toBe(400)

    // 2. 敏感凭据读取 & 写入全部返回 403
    for (const p of ['.ssh/id_rsa', '.env.local', 'vault.json', '.aws/credentials', '.gnupg/key', '.kube/config']) {
      expect((await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=${encodeURIComponent(p)}`)).status).toBe(403)
      expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: p, content: 'pwn' })).status).toBe(403)
    }

    // 3. PUT 额外硬禁止 .git/ 与 node_modules/
    expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: '.git/hooks/pre-commit', content: '#!/bin/sh\nid' })).status).toBe(403)
    expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: '.git/config', content: 'x' })).status).toBe(403)
    expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: 'node_modules/dep/index.js', content: 'x' })).status).toBe(403)

    // 4. 符号链接逃逸与含软链祖先写入拦截
    if (canSymlink) {
      symlinkSync(outside, join(ws, 'escape_dir'), process.platform === 'win32' ? 'junction' : 'dir')
      symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape_file.txt'), 'file')

      expect((await h.call('GET', `/api/tickets/${tkId}/files/tree?scope=project&path=escape_dir`)).status).toBe(403)
      expect((await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=escape_dir/secret.txt`)).status).toBe(403)
      expect((await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=escape_file.txt`)).status).toBe(403)

      // 即使指向根目录内的内部软链也严禁 PUT 写入
      writeFileSync(join(ws, 'real.txt'), 'ok')
      mkdirSync(join(ws, 'realdir'), { recursive: true })
      symlinkSync(join(ws, 'real.txt'), join(ws, 'inner_link.txt'), 'file')
      symlinkSync(join(ws, 'realdir'), join(ws, 'inner_dir_link'), process.platform === 'win32' ? 'junction' : 'dir')

      expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: 'inner_link.txt', content: 'overwrite' })).status).toBe(403)
      expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: 'inner_dir_link/new.txt', content: 'overwrite' })).status).toBe(403)
      expect((await h.call('PUT', `/api/tickets/${tkId}/files/content`, { scope: 'project', path: 'escape_dir/pwn.txt', content: 'overwrite' })).status).toBe(403)
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')
    }
  })

  it('PUT 乐观锁 409 冲突检测、200KB 上限与 API Key 细粒度读写权限校验', async () => {
    const h = await setupHarness()
    const tkId = (await h.host.createTicket('并发编辑与鉴权测试')).ticketId!
    const ws = join(h.workspaceRoot, tkId)
    mkdirSync(ws, { recursive: true })
    const filePath = join(ws, 'notes.md')
    writeFileSync(filePath, '# v1\n')
    const mtime1 = statSync(filePath).mtime.toISOString()

    // 1. 只读 API Key 允许 GET，拒绝 PUT (403)
    const readKey = h.apiKeys.create({ name: 'readonly', scopes: ['read'] }).key
    const ticketKey = h.apiKeys.create({ name: 'writer', scopes: ['tickets'] }).key

    const getWithReadKey = await h.call('GET', `/api/tickets/${tkId}/files/content?scope=project&path=notes.md`, undefined, readKey)
    expect(getWithReadKey.status).toBe(200)

    const putWithReadKey = await h.call('PUT', `/api/tickets/${tkId}/files/content`, {
      scope: 'project',
      path: 'notes.md',
      content: '# hacked',
      expectedMtime: mtime1,
    }, readKey)
    expect(putWithReadKey.status).toBe(403)

    // 2. tickets 作用域 Key 正常保存并刷新 mtime
    const putOk = await h.call('PUT', `/api/tickets/${tkId}/files/content`, {
      scope: 'project',
      path: 'notes.md',
      content: '# v2\n',
      expectedMtime: mtime1,
    }, ticketKey)
    expect(putOk.status).toBe(200)
    expect(putOk.json.ok).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe('# v2\n')

    // 3. 使用过期 mtime1 再次保存应返回 409 冲突
    const putConflict = await h.call('PUT', `/api/tickets/${tkId}/files/content`, {
      scope: 'project',
      path: 'notes.md',
      content: '# stale write\n',
      expectedMtime: mtime1 === putOk.json.mtime ? '1999-01-01T00:00:00.000Z' : mtime1,
    }, ticketKey)
    expect(putConflict.status).toBe(409)
    expect(putConflict.json.error).toBe('conflict')

    // 4. 超过 200KB 内容写入拒绝
    const putTooLarge = await h.call('PUT', `/api/tickets/${tkId}/files/content`, {
      scope: 'project',
      path: 'notes.md',
      content: 'x'.repeat(201 * 1024),
    }, ticketKey)
    expect(putTooLarge.status).toBe(400)
  })
})
