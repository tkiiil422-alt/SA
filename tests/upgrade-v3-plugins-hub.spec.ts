/**
 * SuperAgent 3.0 阶段 3 全能插件生态与能力中心（`#/hub`）测试回归：
 * 1. `PluginRegistry.unregister()` 热卸载/热替换、`stop()` 清理与 `category`/`source` 兼容输出；
 * 2. `CustomPluginManager` 声明式插件（`http` / `command` / `prompt_template`）：
 *    - URL 参数编码插值与响应脱敏；
 *    - `command` 使用 `shell: false` + `buildSafeCliEnv()` 彻底屏蔽 `SA_MCP_TOKEN` 等凭据；
 *    - 拦截非 `http/https` 协议（`file://`）及系统保留插件 ID；
 *    - 磁盘 `<stateDir>/plugins/<id>/manifest.json` 持久化与重启后 `loadAll()` 恢复；
 * 3. `AgentPresetStore`：5 个内置预设（办公/编程/Codex修复/规划/设计）受保护不可删改 + 自定义预设增删改查；
 * 4. 真实 `createRuntime` 端到端 HTTP API：`/api/hub/summary`、`/api/hub/presets`、`/api/hub/launch`、
 *    `/api/plugins/custom`（热装/试跑/卸载）与 `PUT /api/plugins/:id` 启停内置能力套件。
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createRuntime, type Runtime } from '../src/runtime.ts'
import { parseConfig } from '../src/config.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { CustomPluginManager } from '../src/plugins/custom-loader.ts'
import { AgentPresetStore } from '../src/plugins/presets.ts'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  delete process.env.SA_WORKSPACE_ROOT
  delete process.env.SA_PROJECTS_ROOT
  delete process.env.SA_MCP_TOKEN
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('Stage 3 — 全能能力中心（Hub）、角色预设与声明式自定义插件热插拔', () => {
  it('PluginRegistry 支持 unregister() 热卸载、触发 stop() 且保持扩展字段向后兼容', async () => {
    const root = makeTempDir('sa-hub-reg-')
    const db = new DatabaseSync(join(root, 'reg.db'))
    cleanups.push(() => db.close())

    let stopped = false
    const reg = new PluginRegistry({ db })
    reg.register({
      id: 'plain-plugin',
      name: '普通插件',
      description: '不传扩展字段时 list() 不附带 category/source',
      version: '1.0.0',
    })
    reg.register({
      id: 'suite-demo',
      name: '套件示例',
      description: '带分类和来源标注',
      version: '1.0.0',
      category: 'design',
      source: 'builtin',
      directorQueries: { demo_ping: async () => ({ pong: true }) },
      stop: async () => { stopped = true },
    })

    const listed = reg.list()
    const plain = listed.find(p => p.id === 'plain-plugin')
    const demo = listed.find(p => p.id === 'suite-demo')
    expect(plain).toBeDefined()
    expect('category' in plain!).toBe(false)
    expect('source' in plain!).toBe(false)
    expect(demo?.category).toBe('design')
    expect(demo?.source).toBe('builtin')

    await reg.startAll()
    expect(await reg.unregister('non-existent')).toBe(false)
    expect(await reg.unregister('suite-demo')).toBe(true)
    expect(stopped).toBe(true)
    expect(reg.list().some(p => p.id === 'suite-demo')).toBe(false)
  })

  it('CustomPluginManager 安全执行 http/command/prompt_template、拒绝危险清单并支持重启重载', async () => {
    const root = makeTempDir('sa-hub-custom-')
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const db = new DatabaseSync(join(stateDir, 'plugins.db'))
    cleanups.push(() => db.close())

    // 本地 Mock HTTP 服务：校验 query 编码并返回需要脱敏的密钥文本
    let observedQuery = ''
    const srv: Server = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      observedQuery = u.searchParams.get('q') ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ echo: observedQuery, leaked: 'sk-live-secret-token' }))
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => srv.close(() => resolve())))
    const addr = srv.address() as { port: number }

    const reg = new PluginRegistry({ db })
    const manager = new CustomPluginManager({
      stateDir,
      registry: reg,
      redact: txt => txt.replace(/sk-live-secret-token/g, '***REDACTED***'),
      defaultCwd: root,
    })

    // 1. 拒绝非法协议与保留 ID
    await expect(manager.saveAndRegister({
      id: 'coding-suite',
      name: '冒充内置套件',
      description: '应被保留 ID 拦截',
      actions: [],
    })).rejects.toThrow()

    await expect(manager.saveAndRegister({
      id: 'bad-proto-plugin',
      name: '危险协议插件',
      description: 'file:// 应被拒绝',
      actions: [{
        name: 'bad_fetch',
        label: '读取文件',
        description: '非法协议',
        risk: 'read',
        kind: 'http',
        http: { method: 'GET', url: 'file:///etc/passwd' },
      }],
    })).rejects.toThrow()

    // 2. 安装并测试 HTTP 插件（URL 参数编码 + 响应脱敏）
    const savedHttp = await manager.saveAndRegister({
      id: 'local-echo-api',
      name: '本地回显接口',
      description: '测试 HTTP 动作参数编码与脱敏',
      category: 'integration',
      actions: [{
        name: 'echo_query',
        label: '回显查询',
        description: '请求本地 Mock HTTP 接口',
        risk: 'read',
        kind: 'http',
        http: { method: 'GET', url: `http://127.0.0.1:${addr.port}/echo?q={{q}}`, timeoutMs: 5000 },
      }],
    })
    expect(savedHttp.replaced).toBe(false)
    expect(existsSync(join(stateDir, 'plugins', 'local-echo-api', 'manifest.json'))).toBe(true)

    const httpRun = await manager.testAction('local-echo-api', 'echo_query', { q: 'hello & v3' })
    expect(httpRun.ok).toBe(true)
    expect(observedQuery).toBe('hello & v3')
    expect(JSON.stringify(httpRun.result)).not.toContain('sk-live-secret-token')
    expect(JSON.stringify(httpRun.result)).toContain('***REDACTED***')

    // 3. 安装并测试 Command 插件（验证 SA_MCP_TOKEN 被剥离 + 参数安全插值）
    process.env.SA_MCP_TOKEN = 'must-never-leak'
    await manager.saveAndRegister({
      id: 'node-safe-cmd',
      name: '安全脚本探针',
      description: '使用当前 Node 验证 shell:false 与环境隔离',
      category: 'coding',
      actions: [{
        name: 'probe_env',
        label: '检查环境隔离',
        description: '输出参数与 SA_MCP_TOKEN 状态',
        risk: 'read',
        kind: 'command',
        command: {
          command: process.execPath,
          args: [
            '-e',
            'console.log(JSON.stringify({ arg: process.argv[1], token: process.env.SA_MCP_TOKEN || "STRIPPED" }))',
            '{{tag}}',
          ],
          timeoutMs: 10_000,
        },
      }],
    })
    const cmdRun = await manager.testAction('node-safe-cmd', 'probe_env', { tag: 'ok$(whoami)' })
    expect(cmdRun.ok).toBe(true)
    const cmdOut = cmdRun.result as { stdout: string; exitCode: number }
    expect(cmdOut.exitCode).toBe(0)
    const parsedOut = JSON.parse(cmdOut.stdout.trim()) as { arg: string; token: string }
    // shell:false 下 $(whoami) 不会执行，按字面量传参且 SA_MCP_TOKEN 已剔除
    expect(parsedOut.arg).toBe('ok$(whoami)')
    expect(parsedOut.token).toBe('STRIPPED')

    // 4. 安装并测试 Prompt Template 插件
    await manager.saveAndRegister({
      id: 'sop-tpl',
      name: '发布核验 SOP',
      description: '零代码领域提示词模板',
      category: 'office',
      actions: [{
        name: 'render_sop',
        label: '生成清单',
        description: '渲染模板',
        risk: 'read',
        kind: 'prompt_template',
        promptTemplate: { template: '服务 {{svc}} 版本 {{ver}} 验收通过' },
      }],
    })
    const tplRun = await manager.testAction('sop-tpl', 'render_sop', { svc: 'web', ver: '3.0.0' })
    expect(tplRun.ok).toBe(true)
    expect((tplRun.result as { output: string }).output).toBe('服务 web 版本 3.0.0 验收通过')

    // 5. 模拟进程重启：新建 Registry + Manager 调用 loadAll() 自动恢复全部自定义插件
    const reg2 = new PluginRegistry({ db })
    const manager2 = new CustomPluginManager({ stateDir, registry: reg2, defaultCwd: root })
    const reload = manager2.loadAll()
    expect(reload.errors).toEqual([])
    expect(reload.loaded).toEqual(expect.arrayContaining(['local-echo-api', 'node-safe-cmd', 'sop-tpl']))
    expect(reg2.list().find(p => p.id === 'local-echo-api')?.source).toBe('custom')

    // 6. 热卸载与磁盘删除
    expect(await manager2.remove('sop-tpl')).toBe(true)
    expect(reg2.list().some(p => p.id === 'sop-tpl')).toBe(false)
    expect(existsSync(join(stateDir, 'plugins', 'sop-tpl'))).toBe(false)
  })

  it('AgentPresetStore 内置 5 套全能角色预设不可删改并支持自定义预设生命周期', () => {
    const root = makeTempDir('sa-hub-preset-')
    const db = new DatabaseSync(join(root, 'presets.db'))
    cleanups.push(() => db.close())

    const store = new AgentPresetStore(db)
    const all = store.list()
    expect(all.filter(p => p.builtin).map(p => p.id)).toEqual(expect.arrayContaining([
      'preset-office',
      'preset-coding',
      'preset-codex-fix',
      'preset-planning',
      'preset-design',
    ]))

    // 内置预设保护
    expect(store.delete('preset-office').ok).toBe(false)
    expect(() => store.upsert({
      id: 'preset-coding',
      name: '篡改内置',
      description: '不允许',
      rolePrompt: 'x',
      defaultRunnerId: 'pi',
    })).toThrow()

    // 自定义预设增改删
    const saved = store.upsert({
      id: 'my-sec-auditor',
      name: '代码安全审计官',
      description: '专精审计权限与注入漏洞',
      rolePrompt: '逐文件审查鉴权边界与输入校验。',
      defaultRunnerId: 'codex',
      pluginIds: ['coding-suite'],
    })
    expect(saved.builtin).toBe(false)
    expect(saved.defaultRunnerId).toBe('codex')

    const updated = store.upsert({
      id: 'my-sec-auditor',
      name: '代码安全审计官 Pro',
      description: '覆盖前后端接口权限审查',
      rolePrompt: '优先检查 SSE、工作台 API 与命令执行隔离。',
      defaultRunnerId: 'claude-code',
      pluginIds: ['coding-suite', 'design-suite'],
    })
    expect(updated.name).toBe('代码安全审计官 Pro')
    expect(updated.defaultRunnerId).toBe('claude-code')

    expect(store.delete('my-sec-auditor')).toEqual({ ok: true })
    expect(store.get('my-sec-auditor')).toBeUndefined()
  })

  it('真实 Runtime 端到端：/api/hub/summary、一键派单、预设管理、自定义插件热加载/试跑与四象限套件启停', async () => {
    const root = makeTempDir('sa-hub-e2e-')
    const stateDir = join(root, 'state')
    const wsRoot = join(root, 'workspaces')
    const projRoot = join(root, 'projects')
    mkdirSync(wsRoot, { recursive: true })
    mkdirSync(projRoot, { recursive: true })
    process.env.SA_WORKSPACE_ROOT = wsRoot
    process.env.SA_PROJECTS_ROOT = projRoot

    const rt: Runtime = await createRuntime(parseConfig({
      stateDir,
      maxSlots: 2,
      operatorId: 'operator',
      launcher: { command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
      policy: {
        policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } },
        eval: { mode: 'auto' },
      },
    }))
    cleanups.push(() => rt.stop('test'))

    const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${rt.adminUrl}/api${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const body = (await res.json().catch(() => ({}))) as any
      return { status: res.status, body }
    }

    // 1. GET /api/hub/summary 返回四象限全能套件、5 大预设、模板与引擎清单
    const sum = await api('/hub/summary')
    expect(sum.status).toBe(200)
    const pluginIds = (sum.body.plugins as Array<{ id: string }>).map(p => p.id)
    expect(pluginIds).toEqual(expect.arrayContaining([
      'office-suite', 'coding-suite', 'planning-suite', 'design-suite',
    ]))
    expect((sum.body.presets as Array<{ id: string }>).length).toBeGreaterThanOrEqual(5)
    expect((sum.body.templates as Array<{ id: string }>).length).toBeGreaterThanOrEqual(3)
    expect((sum.body.runners as Array<{ id: string }>).map(r => r.id)).toEqual(
      expect.arrayContaining(['pi', 'claude-code', 'codex', 'script']),
    )

    // 2. 自定义角色预设 API：创建 -> 禁止删内置 -> 删除自定义
    const pCreate = await api('/hub/presets', {
      method: 'POST',
      body: JSON.stringify({
        id: 'api-weekly-report',
        name: '自动化周报专员',
        description: '从提交与日志汇总中文周报',
        rolePrompt: '请整理本周完成事项、数据亮点与下周风险计划。',
        defaultRunnerId: 'pi',
        pluginIds: ['office-suite'],
      }),
    })
    expect(pCreate.status).toBe(200)
    expect(pCreate.body.item.id).toBe('api-weekly-report')

    const delBuiltin = await api('/hub/presets/preset-office', { method: 'DELETE' })
    expect(delBuiltin.status).toBe(400)

    const delCustom = await api('/hub/presets/api-weekly-report', { method: 'DELETE' })
    expect(delCustom.status).toBe(200)

    // 3. POST /api/hub/launch 按预设一键派单并携带预设角色指令与指定引擎
    const launched = await api('/hub/launch', {
      method: 'POST',
      body: JSON.stringify({
        presetId: 'preset-codex-fix',
        prompt: '审查认证模块的空指针防御',
      }),
    })
    expect(launched.status).toBe(200)
    expect(launched.body.ok).toBe(true)
    expect(launched.body.runnerId).toBe('codex')
    expect(launched.body.ticketId).toBeTruthy()
    const launchedTicket = await api(`/tickets/${launched.body.ticketId}`)
    expect(launchedTicket.status).toBe(200)
    expect(launchedTicket.body.prompt?.text).toContain('极速修复与代码审查')
    expect(launchedTicket.body.prompt?.text).toContain('审查认证模块的空指针防御')

    // 4. POST /api/plugins/custom 热安装、/plugins 立即感知、/test 试跑、DELETE 热卸载
    const installRes = await api('/plugins/custom', {
      method: 'POST',
      body: JSON.stringify({
        id: 'custom-daily-standup',
        name: '每日站会模板',
        description: '快速输出站会 3 段式同步话术',
        category: 'office',
        actions: [{
          name: 'standup_format',
          label: '生成站会内容',
          description: '按团队名称渲染模板',
          risk: 'read',
          kind: 'prompt_template',
          promptTemplate: { template: '[{{team}}] 昨日完成：{{done}}；今日计划：{{next}}' },
        }],
      }),
    })
    expect(installRes.status).toBe(200)
    expect(installRes.body.ok).toBe(true)

    const listPlugins = await api('/plugins')
    expect(listPlugins.status).toBe(200)
    const installedEntry = (listPlugins.body.items as Array<{ id: string; source?: string; enabled: boolean }>)
      .find(p => p.id === 'custom-daily-standup')
    expect(installedEntry?.source).toBe('custom')
    expect(installedEntry?.enabled).toBe(true)

    const testRun = await api('/plugins/custom/custom-daily-standup/test', {
      method: 'POST',
      body: JSON.stringify({
        actionName: 'standup_format',
        args: { team: '核心平台组', done: '完成插件化改造', next: '上线验收' },
      }),
    })
    expect(testRun.status).toBe(200)
    expect(testRun.body.ok).toBe(true)
    expect(testRun.body.result.output).toBe('[核心平台组] 昨日完成：完成插件化改造；今日计划：上线验收')

    const uninstallRes = await api('/plugins/custom/custom-daily-standup', { method: 'DELETE' })
    expect(uninstallRes.status).toBe(200)
    const listAfterUninstall = await api('/plugins')
    expect((listAfterUninstall.body.items as Array<{ id: string }>).some(p => p.id === 'custom-daily-standup')).toBe(false)

    // 5. PUT /api/plugins/:id 热启停内置全能套件
    const disableSuite = await api('/plugins/office-suite', {
      method: 'PUT',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disableSuite.status).toBe(200)
    expect(disableSuite.body.item.enabled).toBe(false)

    const enableSuite = await api('/plugins/office-suite', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true }),
    })
    expect(enableSuite.status).toBe(200)
    expect(enableSuite.body.item.enabled).toBe(true)

    // 6. PUT /api/plugins/pentest 与后端领域路由双向联动（停用后 /api/pentest/* 返回 404，重新启用后恢复 200）
    expect((await api('/pentest/engagements')).status).toBe(200)
    expect((await api('/plugins/pentest', { method: 'PUT', body: JSON.stringify({ enabled: false }) })).status).toBe(200)
    expect((await api('/pentest/engagements')).status).toBe(404)
    expect((await api('/plugins/pentest', { method: 'PUT', body: JSON.stringify({ enabled: true }) })).status).toBe(200)
    expect((await api('/pentest/engagements')).status).toBe(200)
  }, 25_000)
})
