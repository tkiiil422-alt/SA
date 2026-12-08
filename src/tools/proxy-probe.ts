/**
 * 本地代理与 BaseURL 网关两阶段可行性实测引擎（`ProxyProbeService`）。
 *
 * 针对 5 个目标 AI 工具（`pi` / `claude-code` / `codex` / `opencode` / `agy`）执行两阶段实测矩阵：
 * - 通道 A（`local_mitm_proxy`）：启动本地受控 TLS MITM 代理并注入 `HTTPS_PROXY` + 局部根 CA 环境变量
 *   （`NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` / `CURL_CA_BUNDLE`），验证拦截官方域名、
 *   模型映射、认证头替换与上游转发是否成功，并识别 TLS/证书固定失败；
 * - 通道 B（`env_baseurl_gateway` / `native_config_override`）：验证通过 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` /
 *   `GEMINI_API_BASE_URL` 或 `PI_CODING_AGENT_DIR/models.json` 指向本地网关的回退通路可行性；
 * - 最终生成并持久化 `ToolProxyCapability` 至 `<stateDir>/tool-provider-policy.json`。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { OptionsStore, Provider } from '../admin/options.ts'
import { buildSafeCliEnv } from '../executor/adapters.ts'
import type {
  SyncToolId,
  ToolProxyCapability,
  ToolProxyPreferredStrategy,
  ToolProxyProbeResponse,
  ToolProxyProbeResult,
} from '../shared/api-types.ts'
import { LocalProviderProxy, type InterceptEvent } from './local-proxy.ts'
import { isProviderApiCompatibleWithTool, ALL_SYNC_TOOLS, normalizeSyncToolId, type ToolSyncService } from './sync-service.ts'

export const TOOL_OFFICIAL_DOMAIN: Record<SyncToolId, string> = {
  'claude-code': 'api.anthropic.com',
  codex: 'api.openai.com',
  agy: 'generativelanguage.googleapis.com',
  opencode: 'api.openai.com',
  pi: 'api.anthropic.com',
}

export const TOOL_DEFAULT_BIN: Record<SyncToolId, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  pi: 'pi',
  opencode: 'opencode',
  agy: 'agy',
}

const TLS_CERT_ERROR_RE = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|certificate verify failed|unable to get local issuer certificate|x509|cert(?:ificate)?\s*pinning|unknown authority|tlsv1 alert/i

export interface MitmProbeCallContext {
  toolId: SyncToolId
  binPath?: string
  officialDomain: string
  proxyUrl: string
  caCertPath: string
  caCertPem: string
  env: Record<string, string>
  provider: Provider
  timeoutMs: number
}

export interface MitmProbeCallResult {
  ok: boolean
  status?: number
  error?: string
  stderr?: string
  stdout?: string
}

export interface BaseUrlProbeCallContext {
  toolId: SyncToolId
  binPath?: string
  gatewayBaseUrl: string
  gatewayToken: string
  provider: Provider
  env: Record<string, string>
  timeoutMs: number
}

export interface BaseUrlProbeCallResult {
  ok: boolean
  status?: number
  error?: string
  stderr?: string
  stdout?: string
}

export interface ProxyProbeServiceDeps {
  stateDir: string
  optionsStore: Pick<OptionsStore, 'get'>
  toolSync: ToolSyncService
  homeDir?: string
  resolveBin?: (bin: string) => string | undefined
  gatewayUrl?: () => string | undefined
  prepareProbeToken?: () => { token: string; cleanup: () => void }
  runMitmProbe?: (ctx: MitmProbeCallContext) => Promise<MitmProbeCallResult>
  runBaseUrlProbe?: (ctx: BaseUrlProbeCallContext) => Promise<BaseUrlProbeCallResult>
  now?: () => Date
}

function defaultResolveBin(bin: string, homeDir: string): string | undefined {
  const env = buildSafeCliEnv(undefined, { ...process.env, HOME: homeDir })
  const extraDirs = [
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.npm-global', 'bin'),
    '/usr/local/bin',
  ]
  const dirs = [...extraDirs, ...(env.PATH ?? '').split(delimiter).filter(Boolean)]
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`)
      try {
        if (existsSync(candidate)) return candidate
      } catch { /* ignore */ }
    }
  }
  return undefined
}

function buildProbeProvider(toolId: SyncToolId, mockUpstreamBaseUrl: string): Provider {
  const api: Provider['api'] = toolId === 'claude-code'
    ? 'anthropic-messages'
    : toolId === 'codex'
      ? 'openai-responses'
      : 'openai-completions'
  return {
    id: `probe-${toolId}`,
    name: `Probe ${toolId}`,
    api,
    baseUrl: mockUpstreamBaseUrl,
    apiKey: 'probe-real-upstream-key',
    sessionHeader: '',
    enabled: true,
    models: [
      {
        id: 'probe-target-model',
        label: 'Probe Model',
        description: '',
        reasoning: false,
        vision: false,
        contextWindow: 128_000,
        maxTokens: 4096,
        autoPick: true,
        price: { input: 0, cacheRead: 0, output: 0 },
      },
    ],
  }
}

function buildMinimalCliArgs(toolId: SyncToolId, modelOverride?: string): string[] {
  switch (toolId) {
    case 'claude-code':
      return ['-p', '--output-format', 'json', '--permission-mode', 'plan', ...(modelOverride ? ['--model', modelOverride] : []), 'Reply with OK']
    case 'codex':
      return ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', ...(modelOverride ? ['-m', modelOverride] : []), 'Reply with OK']
    case 'opencode':
      return ['run', '--format', 'json', ...(modelOverride ? ['-m', modelOverride] : []), 'Reply with OK']
    case 'agy':
      return ['-p', 'Reply with OK', '--output-format', 'json', '--mode', 'plan', ...(modelOverride ? ['--model', modelOverride] : [])]
    case 'pi':
      return [...(modelOverride ? ['--model', modelOverride] : []), '-p', 'Reply with OK']
  }
}

/** 创建隔离的各 CLI 配置目录环境变量，防止宿主机已有配置干扰通道 A / 通道 B 实测结果。 */
function createIsolatedToolEnvDirs(baseDir: string): Record<string, string> {
  const dirs = {
    PI_CODING_AGENT_DIR: join(baseDir, 'pi-agent'),
    OPENCODE_CONFIG_DIR: join(baseDir, 'opencode-cfg'),
    CODEX_HOME: join(baseDir, 'codex-home'),
    CLAUDE_CONFIG_DIR: join(baseDir, 'claude-cfg'),
    AGY_HOME: join(baseDir, 'agy-home'),
    XDG_CONFIG_HOME: join(baseDir, 'xdg-config'),
  }
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir, { recursive: true })
  }
  return dirs
}

async function runCliProbeProcess(
  binPath: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const safeEnv = buildSafeCliEnv(env, { ...process.env, ...env })
    const child = spawn(binPath, args, {
      cwd,
      env: safeEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, timeoutMs)
    child.stdout?.on('data', (c: Buffer) => {
      if (stdout.length < 256_000) stdout += c.toString('utf8')
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < 256_000) stderr += c.toString('utf8')
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut })
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr, timedOut })
    })
  })
}

async function startMockProviderUpstream(): Promise<{
  baseUrl: string
  requests: Array<{ method: string; path: string; headers: IncomingMessage['headers']; body: string }>
  close: () => Promise<void>
}> {
  const requests: Array<{ method: string; path: string; headers: IncomingMessage['headers']; body: string }> = []
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      requests.push({
        method: req.method ?? 'POST',
        path: req.url ?? '/',
        headers: req.headers,
        body: bodyStr,
      })
      const urlPath = req.url ?? '/'
      let payload: unknown
      if (urlPath.includes('/messages')) {
        payload = {
          id: 'msg_probe',
          type: 'message',
          role: 'assistant',
          model: 'probe-target-model',
          content: [{ type: 'text', text: 'OK' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }
      } else if (urlPath.includes('/responses')) {
        payload = {
          id: 'resp_probe',
          object: 'response',
          model: 'probe-target-model',
          output_text: 'OK',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        }
      } else {
        payload = {
          id: 'chatcmpl_probe',
          object: 'chat.completion',
          model: 'probe-target-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }
      }
      const raw = JSON.stringify(payload)
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(raw)),
      })
      res.end(raw)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

export function buildBaseUrlGatewayEnv(
  toolId: SyncToolId,
  gatewayBaseUrl: string,
  providerId: string,
  token: string,
): Record<string, string> {
  const base = `${gatewayBaseUrl.replace(/\/+$/, '')}/p/${encodeURIComponent(providerId)}`
  switch (toolId) {
    case 'claude-code':
      return {
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: token,
      }
    case 'codex':
      return {
        OPENAI_BASE_URL: `${base}/v1`,
        OPENAI_API_BASE: `${base}/v1`,
        OPENAI_API_KEY: token,
      }
    case 'agy':
      return {
        GEMINI_API_BASE_URL: base,
        GOOGLE_GEMINI_BASE_URL: base,
        OPENAI_BASE_URL: `${base}/v1`,
        OPENAI_API_KEY: token,
      }
    case 'opencode':
      return {
        OPENAI_BASE_URL: `${base}/v1`,
        ANTHROPIC_BASE_URL: base,
        OPENAI_API_KEY: token,
        ANTHROPIC_API_KEY: token,
      }
    case 'pi':
      return {}
  }
}

export class ProxyProbeService {
  private readonly homeDir: string
  private readonly now: () => Date

  constructor(private readonly deps: ProxyProbeServiceDeps) {
    this.homeDir = deps.homeDir ?? homedir()
    this.now = deps.now ?? (() => new Date())
  }

  private resolveBinary(toolId: SyncToolId): string | undefined {
    const bin = TOOL_DEFAULT_BIN[toolId]
    if (this.deps.resolveBin) return this.deps.resolveBin(bin)
    return defaultResolveBin(bin, this.homeDir)
  }

  /** 对指定或全部 5 个工具执行两阶段实测矩阵，并持久化能力画像。 */
  async probe(opts: {
    toolIds?: readonly string[]
    officialDomains?: Partial<Record<SyncToolId, string>>
    timeoutMs?: number
  } = {}): Promise<ToolProxyProbeResponse> {
    const targets: SyncToolId[] = opts.toolIds && opts.toolIds.length > 0
      ? opts.toolIds
          .map(t => normalizeSyncToolId(t))
          .filter((t): t is SyncToolId => t !== undefined)
      : [...ALL_SYNC_TOOLS]
    const timeoutMs = Math.max(1_000, Math.min(30_000, opts.timeoutMs ?? 10_000))
    const testedAt = this.now().toISOString()

    const results: ToolProxyProbeResult[] = []
    const capabilities: Partial<Record<SyncToolId, ToolProxyCapability>> = {}

    for (const toolId of targets) {
      const result = await this.probeSingleTool(toolId, {
        officialDomain: opts.officialDomains?.[toolId] ?? TOOL_OFFICIAL_DOMAIN[toolId],
        timeoutMs,
        testedAt,
      })
      results.push(result)
      capabilities[toolId] = result.capability
    }

    const saved = this.deps.toolSync.saveProxyCapabilities(capabilities)
    return {
      ok: results.every(r => r.capability.mitmSupported || r.capability.baseUrlEnvSupported),
      testedAt,
      results,
      capabilities: saved,
    }
  }

  private resolveCompatibleGatewayProvider(toolId: SyncToolId): Provider | undefined {
    const binding = this.deps.toolSync.resolveToolProviderBinding(toolId)
    if (binding?.mode === 'third_party' && binding.provider && binding.provider.enabled) {
      if (isProviderApiCompatibleWithTool(toolId, binding.provider.api) && binding.provider.models.length > 0) {
        return binding.provider
      }
    }
    const providers = this.deps.optionsStore.get().models.providers
    return providers.find(p => p.enabled && p.models.length > 0 && isProviderApiCompatibleWithTool(toolId, p.api))
  }

  private async probeSingleTool(
    toolId: SyncToolId,
    ctx: { officialDomain: string; timeoutMs: number; testedAt: string },
  ): Promise<ToolProxyProbeResult> {
    const binPath = this.resolveBinary(toolId)
    const installed = Boolean(binPath)
    const mockUpstream = await startMockProviderUpstream()
    const probeProvider = buildProbeProvider(toolId, mockUpstream.baseUrl)
    const interceptedEvents: InterceptEvent[] = []

    const proxy = new LocalProviderProxy({
      stateDir: this.deps.stateDir,
      interceptDomains: [ctx.officialDomain],
      resolveTarget: ({ host }) => {
        if (host !== ctx.officialDomain.toLowerCase()) return undefined
        return {
          toolId,
          provider: probeProvider,
          defaultModel: 'probe-target-model',
          modelOverride: { '*': 'probe-target-model' },
        }
      },
      getUpstreamProxy: () => {
        const p = this.deps.optionsStore.get().proxy
        return p.enabled ? p : undefined
      },
      onIntercepted: ev => {
        interceptedEvents.push(ev)
      },
    })

    let mitmChannel: ToolProxyProbeResult['mitmChannel'] = { ok: false, latencyMs: 0 }
    let baseUrlChannel: ToolProxyProbeResult['baseUrlChannel'] = { ok: false, latencyMs: 0 }

    try {
      await proxy.listen(0)

      // 通道 A：本地受控 TLS MITM 代理 + 局部 CA 环境变量
      const mitmStart = Date.now()
      const mitmEnv = {
        ...proxy.buildChildEnv(toolId),
        ANTHROPIC_API_KEY: 'sk-ant-probe-placeholder',
        OPENAI_API_KEY: 'sk-openai-probe-placeholder',
        GEMINI_API_KEY: 'gemini-probe-placeholder',
      }

      if (this.deps.runMitmProbe) {
        try {
          const res = await this.deps.runMitmProbe({
            toolId,
            ...(binPath ? { binPath } : {}),
            officialDomain: ctx.officialDomain,
            proxyUrl: proxy.proxyUrl,
            caCertPath: proxy.caCertPath,
            caCertPem: proxy.caCertPem,
            env: mitmEnv,
            provider: probeProvider,
            timeoutMs: ctx.timeoutMs,
          })
          const intercepted = interceptedEvents.length > 0
          const combinedErr = [res.error, res.stderr, res.stdout].filter(Boolean).join('\n')
          const hasCertErr = TLS_CERT_ERROR_RE.test(combinedErr)
          mitmChannel = {
            ok: res.ok && intercepted && !hasCertErr,
            ...(res.status !== undefined ? { status: res.status } : {}),
            intercepted,
            ...(interceptedEvents[0]?.mappedModel ? { upstreamModel: interceptedEvents[0].mappedModel } : {}),
            ...(res.error ? { error: res.error } : hasCertErr ? { error: combinedErr.slice(0, 240) } : {}),
            latencyMs: Date.now() - mitmStart,
          }
        } catch (err) {
          mitmChannel = {
            ok: false,
            intercepted: interceptedEvents.length > 0,
            error: err instanceof Error ? err.message : String(err),
            latencyMs: Date.now() - mitmStart,
          }
        }
      } else if (!binPath) {
        mitmChannel = {
          ok: false,
          intercepted: false,
          error: `未检测到 ${TOOL_DEFAULT_BIN[toolId]} 可执行文件`,
          latencyMs: Date.now() - mitmStart,
        }
      } else {
        const tmpCwd = mkdtempSync(join(tmpdir(), `ghosyn-probe-${toolId}-`))
        try {
          const isolatedDirs = createIsolatedToolEnvDirs(tmpCwd)
          const isolatedMitmEnv = { ...isolatedDirs, ...mitmEnv }
          const mitmArgs = buildMinimalCliArgs(
            toolId,
            toolId === 'pi' ? 'anthropic/claude-sonnet-4-6' : undefined,
          )
          const run = await runCliProbeProcess(binPath, mitmArgs, isolatedMitmEnv, ctx.timeoutMs, tmpCwd)
          const intercepted = interceptedEvents.length > 0
          const combined = `${run.stderr}\n${run.stdout}`
          const hasCertErr = TLS_CERT_ERROR_RE.test(combined)
          mitmChannel = {
            ok: run.code === 0 && intercepted && !hasCertErr && !run.timedOut,
            intercepted,
            ...(interceptedEvents[0]?.mappedModel ? { upstreamModel: interceptedEvents[0].mappedModel } : {}),
            ...(hasCertErr
              ? { error: `TLS/CA 校验失败：${combined.slice(0, 220)}` }
              : run.timedOut
                ? { error: '探测超时未完成代理请求' }
                : !intercepted
                  ? { error: `进程未经过本地 MITM 代理（exit=${run.code}）：${combined.slice(0, 200)}` }
                  : run.code !== 0
                    ? { error: `CLI 返回异常退出码 ${run.code}` }
                    : {}),
            latencyMs: Date.now() - mitmStart,
          }
        } finally {
          rmSync(tmpCwd, { recursive: true, force: true })
        }
      }

      // 通道 B：本地 BaseURL 网关 / 原生配置覆写回退通路
      const baseStart = Date.now()
      const gatewayRequestsBefore = mockUpstream.requests.length
      // 若外部提供了真实 gatewayUrl 且存在兼容已启用服务商，则使用真实网关与合法 providerId；否则退回本地 mock 网关直连探测
      const mockGatewayBase = mockUpstream.baseUrl.replace(/\/v1$/, '')
      const configuredGwUrl = this.deps.gatewayUrl?.()?.trim() || undefined
      const compatibleProvider = configuredGwUrl ? this.resolveCompatibleGatewayProvider(toolId) : undefined
      const useRealGateway = Boolean(configuredGwUrl && compatibleProvider)
      const activeProvider = useRealGateway ? compatibleProvider! : probeProvider
      const gwUrl = useRealGateway ? configuredGwUrl! : mockGatewayBase
      const tokenHandle = this.deps.prepareProbeToken?.()
      const gatewayToken = tokenHandle?.token ?? 'probe-ticket-token'
      const effectiveEnv: Record<string, string> = useRealGateway
        ? buildBaseUrlGatewayEnv(toolId, gwUrl, activeProvider.id, gatewayToken)
        : ((): Record<string, string> => {
            if (toolId === 'claude-code') return { ANTHROPIC_BASE_URL: mockGatewayBase, ANTHROPIC_AUTH_TOKEN: gatewayToken }
            if (toolId === 'codex') return { OPENAI_BASE_URL: `${mockGatewayBase}/v1`, OPENAI_API_KEY: gatewayToken }
            if (toolId === 'agy') return { GEMINI_API_BASE_URL: mockGatewayBase, OPENAI_BASE_URL: `${mockGatewayBase}/v1`, OPENAI_API_KEY: gatewayToken }
            if (toolId === 'opencode') return { OPENAI_BASE_URL: `${mockGatewayBase}/v1`, ANTHROPIC_BASE_URL: mockGatewayBase, OPENAI_API_KEY: gatewayToken }
            return {}
          })()

      try {
        if (this.deps.runBaseUrlProbe) {
          const res = await this.deps.runBaseUrlProbe({
            toolId,
            ...(binPath ? { binPath } : {}),
            gatewayBaseUrl: gwUrl,
            gatewayToken,
            provider: activeProvider,
            env: effectiveEnv,
            timeoutMs: ctx.timeoutMs,
          })
          const reached = res.ok || mockUpstream.requests.length > gatewayRequestsBefore
          baseUrlChannel = {
            ok: res.ok,
            ...(res.status !== undefined ? { status: res.status } : {}),
            gatewayReached: reached,
            ...(res.error ? { error: res.error } : {}),
            latencyMs: Date.now() - baseStart,
          }
        } else if (!binPath) {
          baseUrlChannel = {
            ok: false,
            gatewayReached: false,
            error: `未检测到 ${TOOL_DEFAULT_BIN[toolId]} 可执行文件`,
            latencyMs: Date.now() - baseStart,
          }
        } else {
          const tmpCwd = mkdtempSync(join(tmpdir(), `ghosyn-probe-b-${toolId}-`))
          try {
            const isolatedDirs = createIsolatedToolEnvDirs(tmpCwd)
            const isolatedBaseEnv: Record<string, string> = { ...isolatedDirs, ...effectiveEnv }
            const targetModelId = activeProvider.models[0]?.id ?? 'probe-target-model'
            let cliModelArg: string | undefined

            if (toolId === 'pi') {
              const piProviderId = `sa-${activeProvider.id}`
              const piBaseUrl = useRealGateway
                ? `${gwUrl.replace(/\/+$/, '')}/p/${encodeURIComponent(activeProvider.id)}/v1`
                : `${mockGatewayBase}/v1`
              writeFileSync(join(isolatedDirs.PI_CODING_AGENT_DIR!, 'models.json'), JSON.stringify({
                providers: [{
                  id: piProviderId,
                  api: activeProvider.api,
                  baseUrl: piBaseUrl,
                  apiKey: gatewayToken,
                  models: [{ id: targetModelId }],
                }],
              }))
              cliModelArg = `${piProviderId}/${targetModelId}`
            } else if (useRealGateway) {
              cliModelArg = targetModelId
            }

            const run = await runCliProbeProcess(
              binPath,
              buildMinimalCliArgs(toolId, cliModelArg),
              isolatedBaseEnv,
              ctx.timeoutMs,
              tmpCwd,
            )
            const reached = useRealGateway
              ? run.code === 0 && !run.timedOut
              : mockUpstream.requests.length > gatewayRequestsBefore
            baseUrlChannel = {
              ok: run.code === 0 && reached && !run.timedOut,
              gatewayReached: reached,
              ...(run.code !== 0 || !reached
                ? {
                    error: run.timedOut
                      ? 'BaseURL 网关探测超时'
                      : `BaseURL 通道失败（exit=${run.code}，reached=${reached}）：${`${run.stderr}\n${run.stdout}`.trim().slice(0, 180)}`,
                  }
                : {}),
              latencyMs: Date.now() - baseStart,
            }
          } finally {
            rmSync(tmpCwd, { recursive: true, force: true })
          }
        }
      } finally {
        tokenHandle?.cleanup()
      }
    } finally {
      await proxy.close()
      await mockUpstream.close()
    }

    // 生成策略结论：优先本地 MITM 代理；失败时仅在通道 B 实测通过后标记可用，双通道均失败如实报告
    let preferredStrategy: ToolProxyPreferredStrategy
    let reason: string
    if (mitmChannel.ok && mitmChannel.intercepted) {
      preferredStrategy = 'local_mitm_proxy'
      reason = `通道 A 实测通过：本地 MITM 代理成功拦截 ${ctx.officialDomain} 并完成认证替换与上游转发。`
    } else if (baseUrlChannel.ok) {
      if (toolId === 'pi') {
        preferredStrategy = 'native_config_override'
        reason = mitmChannel.error
          ? `通道 A（MITM：${mitmChannel.error}）未通过，通道 B（PI_CODING_AGENT_DIR/models.json 原生配置覆盖）实测通过。`
          : '通道 B（PI_CODING_AGENT_DIR/models.json 原生配置覆盖）实测通过。'
      } else {
        preferredStrategy = 'env_baseurl_gateway'
        reason = `通道 A（MITM）不可用（${mitmChannel.error ?? '未拦截'}），已自动回退至通道 B（子进程 BaseURL 环境变量 + 网关短效令牌）并实测通过。`
      }
    } else {
      preferredStrategy = toolId === 'pi' ? 'native_config_override' : 'env_baseurl_gateway'
      reason = !installed
        ? `本机未检测到 ${TOOL_DEFAULT_BIN[toolId]}，通道 A（MITM）与通道 B（${toolId === 'pi' ? '原生配置覆盖' : 'BaseURL 环境变量'}）均未实测通过，预设回退策略为 ${preferredStrategy}。`
        : `通道 A（MITM：${mitmChannel.error ?? '失败'}）与通道 B（${toolId === 'pi' ? '原生配置覆盖' : 'BaseURL 环境变量'}：${baseUrlChannel.error ?? '失败'}）实测均未通过，已降级标记为 ${preferredStrategy}（baseUrlEnvSupported=false）。`
    }

    const capability: ToolProxyCapability = {
      toolId,
      mitmSupported: mitmChannel.ok,
      baseUrlEnvSupported: baseUrlChannel.ok,
      preferredStrategy,
      testedAt: ctx.testedAt,
      reason,
    }

    return {
      toolId,
      installed,
      ...(binPath ? { binPath } : {}),
      mitmChannel,
      baseUrlChannel,
      capability,
    }
  }
}
