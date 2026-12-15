/**
 * 万物皆插件 · 用户自定义声明式插件引擎（`CustomPluginManager` · SuperAgent 3.0）。
 *
 * 设计理念：
 * - 用户只需编写简单的 JSON 清单（或在 `#/hub` 向导点几下），即可安全接入：
 *   1) `http`：任意内部/外部 HTTP REST 接口（仅允许 http/https，自动脱敏响应）；
 *   2) `command`：宿主机脚本或 CLI 工具（强制 `shell: false` 参数数组与最小安全环境 `buildSafeCliEnv`，杜绝 Shell 注入与密钥泄露）；
 *   3) `prompt_template`：零成本领域知识/专家模板注入（带参数插值）；
 * - 支持持久化落盘（`<stateDir>/plugins/<id>/manifest.json`）、零重启热注册/热更新/热卸载以及一键在线试跑测试。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { buildSafeCliEnv } from '../executor/adapters.ts'
import { containsSentinelSurrogate, type SentinelProxyService } from '../security/sentinel-proxy.ts'
import type { PluginRegistry } from './registry.ts'
import type { PluginCategory, SubsystemPlugin } from './types.ts'

const SAFE_PLUGIN_ID = /^[a-z][a-z0-9-]{1,40}$/
const SAFE_ACTION_NAME = /^[a-z][a-z0-9_]{1,48}$/
const RESERVED_PLUGIN_IDS = new Set([
  'memory-skills', 'contracts', 'scheduler', 'engineering-factory', 'missions',
  'remote-nodes', 'evolution', 'office-suite', 'coding-suite', 'planning-suite',
  'design-suite', 'pentest', 'defense', 'ai-tools',
])

const HttpActionConfigSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET'),
  url: z.string().trim().min(1).max(1000).refine(v => {
    try {
      const normalized = v.replace(/\{\{[A-Za-z0-9_.-]+\}\}/g, 'x')
      const u = new URL(normalized)
      return u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
      return false
    }
  }, '仅支持 http:// 或 https:// 协议地址'),
  headers: z.record(z.string().min(1).max(120), z.string().max(1000)).optional(),
  bodyTemplate: z.string().max(8000).optional(),
  timeoutMs: z.number().int().min(500).max(60_000).default(15_000),
}).strict()

const CommandActionConfigSchema = z.object({
  command: z.string().trim().min(1).max(300),
  args: z.array(z.string().max(1000)).max(24).default([]),
  cwd: z.string().trim().max(400).optional(),
  timeoutMs: z.number().int().min(500).max(120_000).default(30_000),
}).strict()

const PromptTemplateConfigSchema = z.object({
  template: z.string().min(1).max(8000),
}).strict()

export const CustomPluginActionSchema = z.object({
  name: z.string().trim().regex(SAFE_ACTION_NAME, '动作名需为小写字母开头，仅含小写字母/数字/下划线（2~49位）'),
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300),
  risk: z.enum(['read', 'action', 'high_risk']).default('read'),
  kind: z.enum(['http', 'command', 'prompt_template']),
  http: HttpActionConfigSchema.optional(),
  command: CommandActionConfigSchema.optional(),
  promptTemplate: PromptTemplateConfigSchema.optional(),
}).strict().superRefine((val, ctx) => {
  if (val.kind === 'http' && !val.http) {
    ctx.addIssue({ code: 'custom', path: ['http'], message: 'kind=http 时必须提供 http 配置' })
  }
  if (val.kind === 'command' && !val.command) {
    ctx.addIssue({ code: 'custom', path: ['command'], message: 'kind=command 时必须提供 command 配置' })
  }
  if (val.kind === 'prompt_template' && !val.promptTemplate) {
    ctx.addIssue({ code: 'custom', path: ['promptTemplate'], message: 'kind=prompt_template 时必须提供 promptTemplate 配置' })
  }
})

export const CustomPluginManifestSchema = z.object({
  id: z.string().trim().regex(SAFE_PLUGIN_ID, '插件 ID 需为小写字母开头，仅含小写字母/数字/连字符（2~41位）')
    .refine(id => !RESERVED_PLUGIN_IDS.has(id), '不能占用系统内置插件保留 ID'),
  name: z.string().trim().min(1, '请填写插件名称').max(60),
  description: z.string().trim().min(1, '请填写一句话说明').max(300),
  version: z.string().trim().min(1).max(24).default('1.0.0'),
  category: z.enum(['office', 'coding', 'planning', 'design', 'integration', 'custom']).default('custom'),
  author: z.string().trim().max(60).optional(),
  directorPrompt: z.string().trim().max(2000).optional(),
  workerPrompt: z.string().trim().max(2000).optional(),
  actions: z.array(CustomPluginActionSchema).max(20).default([]),
}).strict().superRefine((m, ctx) => {
  const seen = new Set<string>()
  m.actions.forEach((a, idx) => {
    if (seen.has(a.name)) ctx.addIssue({ code: 'custom', path: ['actions', idx, 'name'], message: `动作名重复：${a.name}` })
    seen.add(a.name)
  })
})

export type CustomPluginAction = z.infer<typeof CustomPluginActionSchema>
export type CustomPluginManifest = z.infer<typeof CustomPluginManifestSchema>

export const CUSTOM_PLUGIN_STARTER_TEMPLATES: Array<{
  id: string
  title: string
  description: string
  manifest: CustomPluginManifest
}> = [
  {
    id: 'http-webhook',
    title: 'HTTP 接口接入示例',
    description: '把任意公司内部接口、知识库搜索或行情 API 变成 AI 可调用工具。',
    manifest: {
      id: 'custom-weather-lookup',
      name: '示例：城市天气查询',
      description: '通过声明式 HTTP 接口实时查询指定城市天气，零代码快速接入外部 API。',
      version: '1.0.0',
      category: 'integration',
      directorPrompt: '当主人询问城市天气时，可调用 `custom_weather_get({city:"Beijing"})` 获取实时结果。',
      actions: [
        {
          name: 'custom_weather_get',
          label: '查询城市天气',
          description: '调用 HTTP 接口获取城市气象信息',
          risk: 'read',
          kind: 'http',
          http: {
            method: 'GET',
            url: 'https://wttr.in/{{city}}?format=j1',
            timeoutMs: 12000,
          },
        },
      ],
    },
  },
  {
    id: 'cli-tool',
    title: '本地命令脚本插件',
    description: '安全封装宿主机可执行脚本（无 Shell 注入风险），适合系统巡检与自动化检查。',
    manifest: {
      id: 'custom-disk-health',
      name: '示例：主机磁盘与负载快检',
      description: '安全执行受控只读系统命令检查磁盘挂载状态。',
      version: '1.0.0',
      category: 'custom',
      actions: [
        {
          name: 'custom_disk_usage',
          label: '检查磁盘占用',
          description: '运行 df -h 查看磁盘空间',
          risk: 'read',
          kind: 'command',
          command: {
            command: 'df',
            args: ['-h'],
            timeoutMs: 10000,
          },
        },
      ],
    },
  },
  {
    id: 'prompt-expert',
    title: '领域专家与 SOP 插件',
    description: '无需写任何后端代码，把团队规范、写作模板或审计方法注入 SA助手和执行工人。',
    manifest: {
      id: 'custom-release-sop',
      name: '示例：发版前核验清单',
      description: '为团队发布流程注入标准核对项，提醒 SA助手和工人逐项确认。',
      version: '1.0.0',
      category: 'office',
      directorPrompt: '发布新版本前必须核对版本号、变更日志、回滚预案与健康探针结果。',
      workerPrompt: '执行发布相关任务时，必须在报告末尾附上测试通过证明与回滚步骤。',
      actions: [
        {
          name: 'custom_release_checklist',
          label: '生成发布检查单',
          description: '按服务名和版本号生成发布检查模板',
          risk: 'read',
          kind: 'prompt_template',
          promptTemplate: {
            template: '【发布检查单】\n- 目标服务：{{service}}\n- 发布版本：{{version}}\n1. 类型检查与自动化测试已 100% 通过\n2. 备份与一键回滚路径已就绪\n3. 线上健康探针与端到端页面巡检完成',
          },
        },
      ],
    },
  },
]

const MAX_OUTPUT_CHARS = 16_000

function interpolate(text: string, args: Record<string, unknown>, urlEncode = false): string {
  return text.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_match, key: string) => {
    const val = args[key]
    if (val === undefined || val === null) return ''
    const raw = typeof val === 'string' ? val : JSON.stringify(val)
    return urlEncode ? encodeURIComponent(raw) : raw
  })
}

function runSafeCommand(
  command: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number },
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string; durationMs: number }> {
  const started = Date.now()
  return new Promise(resolveRun => {
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (ok: boolean, code: number): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolveRun({ ok, code, stdout, stderr, durationMs: Date.now() - started })
    }
    let child
    try {
      child = spawn(command, args, {
        cwd: opts.cwd ? resolve(opts.cwd) : undefined,
        env: buildSafeCliEnv(),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error)
      finish(false, 127)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      stderr += `\n命令执行超过 ${opts.timeoutMs}ms 已终止`
      finish(false, 124)
    }, opts.timeoutMs)
    timer.unref()
    child.stdout?.on('data', chunk => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += String(chunk)
    })
    child.stderr?.on('data', chunk => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += String(chunk)
    })
    child.on('error', err => {
      stderr += err.message
      finish(false, 127)
    })
    child.on('close', code => {
      const c = typeof code === 'number' ? code : 1
      finish(c === 0, c)
    })
  })
}

export interface CustomPluginManagerDeps {
  stateDir: string
  registry: PluginRegistry
  redact?: (text: string) => string
  fetchFn?: typeof fetch
  defaultCwd?: string
  /** 宿主机 Sentinel 代位凭据代理：检测到 `ghosyn_surr_*` 代位令牌时自动接管出站转发、域名校验与响应脱敏。 */
  sentinel?: Pick<SentinelProxyService, 'forwardRequest' | 'proxyUrl'>
}

export class CustomPluginManager {
  private readonly pluginsDir: string
  private readonly manifests = new Map<string, CustomPluginManifest>()

  constructor(private readonly deps: CustomPluginManagerDeps) {
    this.pluginsDir = join(resolve(deps.stateDir), 'plugins')
    mkdirSync(this.pluginsDir, { recursive: true })
  }

  private manifestPath(id: string): string {
    return join(this.pluginsDir, id, 'manifest.json')
  }

  private redact(text: string): string {
    return this.deps.redact ? this.deps.redact(text) : text
  }

  private async executeAction(action: CustomPluginAction, args: Record<string, unknown>): Promise<unknown> {
    if (action.kind === 'prompt_template' && action.promptTemplate) {
      return {
        ok: true,
        action: action.name,
        output: this.redact(interpolate(action.promptTemplate.template, args, false)),
      }
    }
    if (action.kind === 'command' && action.command) {
      const resolvedArgs = action.command.args.map(a => interpolate(a, args, false))
      const res = await runSafeCommand(action.command.command, resolvedArgs, {
        cwd: action.command.cwd || this.deps.defaultCwd,
        timeoutMs: action.command.timeoutMs,
      })
      return {
        ok: res.ok,
        exitCode: res.code,
        durationMs: res.durationMs,
        stdout: this.redact(res.stdout).slice(0, MAX_OUTPUT_CHARS),
        ...(res.stderr ? { stderr: this.redact(res.stderr).slice(0, 4000) } : {}),
      }
    }
    if (action.kind === 'http' && action.http) {
      const targetUrl = interpolate(action.http.url, args, true)
      let parsedUrl: URL
      try {
        parsedUrl = new URL(targetUrl)
      } catch {
        return { ok: false, error: `生成后的请求地址非法：${targetUrl}` }
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return { ok: false, error: '仅允许 http/https 协议请求' }
      }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(action.http.headers ?? {})) {
        headers[k] = interpolate(v, args, false)
      }
      const hasBody = action.http.method !== 'GET' && action.http.method !== 'DELETE' && action.http.bodyTemplate
      const bodyText = hasBody ? interpolate(action.http.bodyTemplate!, args, false) : undefined
      if (bodyText && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json'
      }
      const hasSurrogate = containsSentinelSurrogate(parsedUrl.toString())
        || Object.values(headers).some(containsSentinelSurrogate)
        || (bodyText ? containsSentinelSurrogate(bodyText) : false)
      const started = Date.now()
      if (hasSurrogate) {
        if (!this.deps.sentinel) {
          return {
            ok: false,
            status: 403,
            blocked: true,
            viaSentinel: true,
            durationMs: Date.now() - started,
            error: '检测到 Sentinel 代位凭据令牌（ghosyn_surr_*），但当前未启用宿主机 Sentinel 代位代理，已安全拦截本次出站请求。',
          }
        }
        try {
          const sentRes = await this.deps.sentinel.forwardRequest({
            targetUrl: parsedUrl.toString(),
            method: action.http.method,
            headers,
            ...(bodyText !== undefined ? { body: bodyText } : {}),
            timeoutMs: action.http.timeoutMs,
          })
          if (sentRes.blocked) {
            return {
              ok: false,
              status: sentRes.status,
              blocked: true,
              viaSentinel: true,
              durationMs: Date.now() - started,
              error: this.redact(sentRes.reason || sentRes.body),
            }
          }
          const safeText = this.redact(sentRes.body).slice(0, MAX_OUTPUT_CHARS)
          let parsedJson: unknown
          try { parsedJson = JSON.parse(safeText) } catch { /* text response */ }
          return {
            ok: sentRes.ok,
            status: sentRes.status,
            viaSentinel: true,
            durationMs: Date.now() - started,
            ...(parsedJson !== undefined ? { data: parsedJson } : { text: safeText }),
          }
        } catch (err) {
          return {
            ok: false,
            viaSentinel: true,
            durationMs: Date.now() - started,
            error: this.redact(err instanceof Error ? err.message : String(err)),
          }
        }
      }
      const fetchImpl = this.deps.fetchFn ?? fetch
      try {
        const res = await fetchImpl(parsedUrl.toString(), {
          method: action.http.method,
          headers,
          ...(bodyText ? { body: bodyText } : {}),
          signal: AbortSignal.timeout(action.http.timeoutMs),
        })
        const rawText = await res.text()
        const safeText = this.redact(rawText).slice(0, MAX_OUTPUT_CHARS)
        let parsedJson: unknown
        try { parsedJson = JSON.parse(safeText) } catch { /* text response */ }
        return {
          ok: res.ok,
          status: res.status,
          durationMs: Date.now() - started,
          ...(parsedJson !== undefined ? { data: parsedJson } : { text: safeText }),
        }
      } catch (err) {
        return {
          ok: false,
          durationMs: Date.now() - started,
          error: this.redact(err instanceof Error ? err.message : String(err)),
        }
      }
    }
    return { ok: false, error: `不支持的自定义插件动作类型：${action.kind}` }
  }

  private buildSubsystemPlugin(manifest: CustomPluginManifest): SubsystemPlugin {
    const directorQueries: NonNullable<SubsystemPlugin['directorQueries']> = {}
    const directorActions: NonNullable<SubsystemPlugin['directorActions']> = {}
    const directorHighRiskActions: NonNullable<SubsystemPlugin['directorHighRiskActions']> = {}

    for (const act of manifest.actions) {
      if (act.risk === 'read') {
        directorQueries[act.name] = async args => this.executeAction(act, args)
      } else if (act.risk === 'action') {
        directorActions[act.name] = async args => this.executeAction(act, args)
      } else {
        directorHighRiskActions[act.name] = {
          summary: args => `[自定义插件 ${manifest.name}] 执行 ${act.label} (${JSON.stringify(args).slice(0, 120)})`,
          execute: async args => this.executeAction(act, args),
        }
      }
    }

    const cat: PluginCategory = manifest.category
    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      category: cat,
      source: 'custom',
      ...(Object.keys(directorQueries).length > 0 ? { directorQueries } : {}),
      ...(Object.keys(directorActions).length > 0 ? { directorActions } : {}),
      ...(Object.keys(directorHighRiskActions).length > 0 ? { directorHighRiskActions } : {}),
      ...(manifest.directorPrompt ? { directorPromptSection: () => `[插件:${manifest.name}] ${manifest.directorPrompt}` } : {}),
      ...(manifest.workerPrompt ? { workerPromptSection: () => `【自定义插件:${manifest.name}】\n${manifest.workerPrompt}` } : {}),
    }
  }

  /** 启动时扫描 `<stateDir>/plugins/<id>/manifest.json` 并热注册所有合法自定义插件。 */
  loadAll(): { loaded: string[]; errors: Array<{ dir: string; error: string }> } {
    const loaded: string[] = []
    const errors: Array<{ dir: string; error: string }> = []
    if (!existsSync(this.pluginsDir)) return { loaded, errors }
    const entries = readdirSync(this.pluginsDir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const file = join(this.pluginsDir, ent.name, 'manifest.json')
      if (!existsSync(file)) continue
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
        const manifest = CustomPluginManifestSchema.parse(raw)
        if (manifest.id !== ent.name) {
          throw new Error(`目录名 (${ent.name}) 与清单 id (${manifest.id}) 不一致`)
        }
        this.manifests.set(manifest.id, manifest)
        if (this.deps.registry.get(manifest.id)) {
          // 启动阶段同步替换同 id 自定义插件句柄
          void this.deps.registry.unregister(manifest.id)
        }
        this.deps.registry.register(this.buildSubsystemPlugin(manifest))
        loaded.push(manifest.id)
      } catch (err) {
        errors.push({ dir: ent.name, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return { loaded, errors }
  }

  listManifests(): CustomPluginManifest[] {
    return [...this.manifests.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  getManifest(id: string): CustomPluginManifest | undefined {
    return this.manifests.get(id)
  }

  /** 校验、落盘并零重启热更新/注册自定义插件。 */
  async saveAndRegister(raw: unknown): Promise<{ manifest: CustomPluginManifest; replaced: boolean }> {
    const manifest = CustomPluginManifestSchema.parse(raw)
    if (this.deps.registry.get(manifest.id) && !this.manifests.has(manifest.id)) {
      throw new Error(`插件 ID "${manifest.id}" 已被内置系统占用`)
    }
    const dir = join(this.pluginsDir, manifest.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(this.manifestPath(manifest.id), JSON.stringify(manifest, null, 2), 'utf8')
    const replaced = await this.deps.registry.unregister(manifest.id)
    this.manifests.set(manifest.id, manifest)
    this.deps.registry.register(this.buildSubsystemPlugin(manifest))
    return { manifest, replaced }
  }

  /** 热卸载并删除本地自定义插件目录。 */
  async remove(id: string): Promise<boolean> {
    if (!SAFE_PLUGIN_ID.test(id)) return false
    const existed = this.manifests.has(id) || existsSync(this.manifestPath(id))
    await this.deps.registry.unregister(id)
    this.manifests.delete(id)
    const dir = join(this.pluginsDir, id)
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
    return existed
  }

  /** 在线试跑指定自定义插件中的单个动作（供 `#/hub` 测试验证面板使用）。 */
  async testAction(id: string, actionName: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; durationMs: number; result: unknown }> {
    const manifest = this.manifests.get(id)
    if (!manifest) throw new Error(`找不到自定义插件：${id}`)
    const action = manifest.actions.find(a => a.name === actionName)
    if (!action) throw new Error(`插件 ${id} 中不存在动作：${actionName}`)
    const started = Date.now()
    const result = await this.executeAction(action, args)
    const ok = !(result && typeof result === 'object' && 'ok' in result && (result as { ok?: unknown }).ok === false)
    return { ok, durationMs: Date.now() - started, result }
  }
}
