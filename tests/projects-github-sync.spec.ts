/** 项目库 GitHub 同步、令牌脱敏与路由端到端单测。 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
import { ProjectService, normalizeGithubRepo } from '../src/projects/service.ts'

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

describe('projects github sync', () => {
  it('normalizes valid github repo formats and rejects unsafe URLs', () => {
    expect(normalizeGithubRepo('tkiiil422-alt/SA')).toEqual({
      slug: 'tkiiil422-alt/SA',
      cloneUrl: 'https://github.com/tkiiil422-alt/SA.git',
      defaultName: 'SA',
    })
    expect(normalizeGithubRepo('https://github.com/acme/my.repo.git/')).toEqual({
      slug: 'acme/my.repo',
      cloneUrl: 'https://github.com/acme/my.repo.git',
      defaultName: 'my.repo',
    })
    expect(normalizeGithubRepo('git@github.com:acme/app-core.git')).toEqual({
      slug: 'acme/app-core',
      cloneUrl: 'https://github.com/acme/app-core.git',
      defaultName: 'app-core',
    })
    expect(() => normalizeGithubRepo('file:///etc/passwd')).toThrow()
    expect(() => normalizeGithubRepo('https://gitlab.com/a/b')).toThrow()
    expect(() => normalizeGithubRepo('../escape/repo')).toThrow()
    expect(() => normalizeGithubRepo('--upload-pack=sh/repo')).toThrow()
  })

  it('clones new project, updates existing project with snapshots, scrubs token, and exposes HTTP routes', async () => {
    const dir = tempDir('sa-gh-sync-')
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    dbs.push(db)
    const stateDir = join(dir, 'state')
    const projectsRoot = join(dir, 'projects')
    const workspaceRoot = join(dir, 'workspaces')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(projectsRoot, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })

    const calls: Array<{ args: string[]; cwd: string; env?: Record<string, string> }> = []
    let fakeCommit = '1111111111111111111111111111111111111111'
    let failAuth = false

    const projects = new ProjectService({
      db,
      root: projectsRoot,
      workspaceRoot,
      limits: () => ({ maxUploadMb: 200, maxExtractMb: 500, maxFiles: 10000 }),
      gitRunner: async (rawArgs, opts) => {
        const args = [...rawArgs]
        calls.push({ args, cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}) })
        if (args.includes('clone')) {
          if (failAuth) {
            return { code: 128, stdout: '', stderr: 'fatal: Authentication failed for token ghp_secret_999' }
          }
          const targetDir = args[args.length - 1]!
          mkdirSync(join(targetDir, '.git'), { recursive: true })
          writeFileSync(join(targetDir, 'README.md'), `# synced ${fakeCommit}\n`)
          return { code: 0, stdout: '', stderr: '' }
        }
        if (args.includes('rev-parse') && args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' }
        if (args.includes('remote') && args.includes('get-url')) return { code: 0, stdout: 'https://github.com/tkiiil422-alt/SA.git\n', stderr: '' }
        if (args.includes('fetch')) {
          writeFileSync(join(opts.cwd, 'README.md'), `# synced ${fakeCommit}\n`)
          writeFileSync(join(opts.cwd, 'newfile.ts'), 'export const x = 1\n')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' }
        if (args.includes('rev-parse') && args.includes('--verify')) return { code: 0, stdout: `${fakeCommit}\n`, stderr: '' }
        if (args.includes('rev-parse') && args.includes('HEAD')) return { code: 0, stdout: `${fakeCommit}\n`, stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    // 1. 鉴权失败时错误消息绝不泄露 PAT
    failAuth = true
    await expect(projects.syncFromGithub({ repo: 'tkiiil422-alt/SA', token: 'ghp_secret_999' }))
      .rejects.toThrow(/GitHub 鉴权失败/)
    try {
      await projects.syncFromGithub({ repo: 'tkiiil422-alt/SA', token: 'ghp_secret_999' })
    } catch (e: any) {
      expect(String(e.message)).not.toContain('ghp_secret_999')
    }
    failAuth = false

    // 2. 通过 HTTP 路由测试 github-sources、github-sync 新建与 /:id/sync 更新
    const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
    options.update('github', { ...options.get().github, enabled: true, repos: ['tkiiil422-alt/SA', 'tkiiil422-alt/PX'], defaultBase: 'main' })
    const auth = new AdminAuth({ stateDir })
    auth.init()
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const fakeHost = {
      githubTokenSet: () => true,
      ticket: () => undefined,
      paused: () => false,
    } as unknown as AdminHost

    const api = createAdminApi({
      host: fakeHost,
      auth,
      options,
      ledger,
      events,
      cliToken: 'tok-proj',
      projects,
      githubToken: () => 'ghp_secret_999',
    })

    async function callApi(method: string, path: string, body?: unknown) {
      let status = 200
      let raw = ''
      const req = {
        method,
        url: path,
        headers: { authorization: 'Bearer tok-proj', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev: string, fn: (chunk?: Buffer) => void) {
          if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
          if (ev === 'end') fn()
        },
      } as any
      const res = {
        writeHead(s: number) { status = s },
        setHeader() {},
        end(chunk?: string | Buffer) { if (chunk) raw += chunk.toString() },
      } as any
      await api(req, res)
      return { status, json: raw ? JSON.parse(raw) : undefined }
    }

    const srcRes = await callApi('GET', '/api/projects/github-sources')
    expect(srcRes.status).toBe(200)
    expect(srcRes.json.repos).toEqual(['tkiiil422-alt/SA', 'tkiiil422-alt/PX'])
    expect(srcRes.json.tokenSet).toBe(true)

    const createRes = await callApi('POST', '/api/projects/github-sync', {
      repo: 'tkiiil422-alt/SA',
      branch: 'main',
      name: 'SA-主力仓',
    })
    expect(createRes.status).toBe(200)
    expect(createRes.json.created).toBe(true)
    expect(createRes.json.repo).toBe('tkiiil422-alt/SA')
    expect(createRes.json.commit).toBe(fakeCommit)

    const projectId = createRes.json.projectId as string
    const detail1 = projects.get(projectId)!
    expect(detail1.sourceType).toBe('github')
    expect(detail1.githubRepo).toBe('tkiiil422-alt/SA')
    expect(detail1.githubBranch).toBe('main')
    expect(detail1.lastCommit).toBe(fakeCommit)
    expect(detail1.files).toBe(1)

    // 确认 git clone 参数使用环境变量 GIT_CONFIG_* 注入请求头与 HTTP/1.1 参数而非写在命令行参数或 URL 里
    const cloneCall = calls.find(c => c.args.includes('clone'))!
    expect(cloneCall.env?.GIT_CONFIG_COUNT).toBe('4')
    expect(cloneCall.env?.GIT_CONFIG_KEY_0).toBe('http.extraheader')
    expect(cloneCall.env?.GIT_CONFIG_VALUE_0).toMatch(/^AUTHORIZATION: basic /)
    expect(cloneCall.env?.GIT_CONFIG_KEY_1).toBe('http.version')
    expect(cloneCall.env?.GIT_CONFIG_VALUE_1).toBe('HTTP/1.1')
    expect(cloneCall.env?.GIT_CONFIG_KEY_2).toBe('http.lowSpeedLimit')
    expect(cloneCall.env?.GIT_CONFIG_VALUE_2).toBe('1000')
    expect(cloneCall.env?.GIT_CONFIG_KEY_3).toBe('http.lowSpeedTime')
    expect(cloneCall.env?.GIT_CONFIG_VALUE_3).toBe('45')
    expect(cloneCall.args).toContain('https://github.com/tkiiil422-alt/SA.git')
    expect(cloneCall.args.some(a => a.includes('ghp_secret_999') || a.includes('AUTHORIZATION'))).toBe(false)

    // 3. 增量拉取更新 /:id/sync
    fakeCommit = '2222222222222222222222222222222222222222'
    const updateRes = await callApi('POST', `/api/projects/${projectId}/sync`, {})
    expect(updateRes.status).toBe(200)
    expect(updateRes.json.created).toBe(false)
    expect(updateRes.json.commit).toBe(fakeCommit)
    const detail2 = projects.get(projectId)!
    expect(detail2.lastCommit).toBe(fakeCommit)
    expect(detail2.files).toBe(2)

    projects.close()
  })
})
