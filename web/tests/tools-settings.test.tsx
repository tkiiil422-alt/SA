// @vitest-environment jsdom
/**
 * M5a 前端回归与交互测试：
 * - 验证 `AiToolsPage` 的「跨工具同步矩阵（MCP & SKILL）」针对 5 个工具逐个勾选/取消；
 * - 验证 `PUT /api/tools/assignments`、`POST /api/tools/sync/preview`、`POST /api/tools/sync` 请求与反馈展示；
 * - 验证 `POST /api/tools/proxy-probe` 触发及 5 工具 `local_mitm_proxy` vs `env_baseurl_gateway` 实测明细渲染；
 * - 验证 `Settings`（`#/settings/models`）中「官方账号登录」vs「系统三方服务商」双模式切换、分工具覆盖、`modelOverride` 映射与保存。
 */
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiToolsPage } from '../src/tools'
import { Settings } from '../src/settings'
import { DialogHost, ToastHost } from '../src/ui'
import type { ToolProviderPolicyConfig, ToolProxyCapability, ToolSyncStateResponse } from '../../src/shared/api-types'

describe('跨工具 MCP/SKILL 同步矩阵、本地代理可行性实测与服务商双模式配置', () => {
  const origFetch = globalThis.fetch
  let requests: Array<{ url: string; method: string; body?: any }> = []
  let syncState: ToolSyncStateResponse
  let providerPolicy: ToolProviderPolicyConfig
  let proxyCapabilities: Record<string, ToolProxyCapability>

  beforeEach(() => {
    localStorage.clear()
    location.hash = '#/tools'
    requests = []

    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('min-width: 960px'),
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    Element.prototype.scrollIntoView = vi.fn()

    proxyCapabilities = {
      pi: {
        toolId: 'pi',
        mitmSupported: true,
        baseUrlEnvSupported: true,
        preferredStrategy: 'local_mitm_proxy',
        testedAt: '2026-12-08T10:00:00.000Z',
        reason: 'Node 运行时信任 NODE_EXTRA_CA_CERTS，已通过本地 MITM 代理转发官方域名',
      },
      'claude-code': {
        toolId: 'claude-code',
        mitmSupported: false,
        baseUrlEnvSupported: true,
        preferredStrategy: 'env_baseurl_gateway',
        testedAt: '2026-12-08T10:00:00.000Z',
        reason: '检测到 TLS 证书校验拒绝自签 CA，自动回退 ANTHROPIC_BASE_URL 本地网关',
      },
      codex: {
        toolId: 'codex',
        mitmSupported: false,
        baseUrlEnvSupported: true,
        preferredStrategy: 'env_baseurl_gateway',
        testedAt: '2026-12-08T10:00:00.000Z',
        reason: 'Rust 二进制未加载局部 CA，自动回退 OPENAI_BASE_URL 本地网关',
      },
      opencode: {
        toolId: 'opencode',
        mitmSupported: true,
        baseUrlEnvSupported: true,
        preferredStrategy: 'local_mitm_proxy',
        testedAt: '2026-12-08T10:00:00.000Z',
        reason: '支持 HTTPS_PROXY + 局部根 CA',
      },
      agy: {
        toolId: 'agy',
        mitmSupported: false,
        baseUrlEnvSupported: true,
        preferredStrategy: 'native_config_override',
        testedAt: '2026-12-08T10:00:00.000Z',
        reason: '使用受控临时配置目录与环境变量隔离网关',
      },
    }

    providerPolicy = {
      defaultMode: 'official',
      tools: {},
      updatedAt: '2026-12-08T10:00:00.000Z',
    }

    syncState = {
      tools: [
        {
          toolId: 'pi',
          label: 'Pi Agent',
          mcpPath: '/home/ghost/.pi/agent/mcp.json',
          mcpExists: true,
          mcpFormat: 'json',
          skillsDir: '/home/ghost/.pi/agent/skills',
          skillsDirExists: true,
          managedMcpIds: ['notion-mcp'],
          managedSkillSlugs: ['code-audit'],
          pathDetected: true,
        },
        {
          toolId: 'claude-code',
          label: 'Claude Code CLI',
          mcpPath: '/home/ghost/.claude.json',
          mcpExists: true,
          mcpFormat: 'json',
          skillsDir: '/home/ghost/.claude/skills',
          skillsDirExists: true,
          managedMcpIds: [],
          managedSkillSlugs: [],
          pathDetected: true,
        },
        {
          toolId: 'codex',
          label: 'OpenAI Codex CLI',
          mcpPath: '/home/ghost/.codex/config.toml',
          mcpExists: true,
          mcpFormat: 'toml',
          skillsDir: '/home/ghost/.codex/skills',
          skillsDirExists: true,
          managedMcpIds: [],
          managedSkillSlugs: [],
          pathDetected: true,
        },
        {
          toolId: 'opencode',
          label: 'OpenCode CLI',
          mcpPath: '/home/ghost/.config/opencode/opencode.jsonc',
          mcpExists: false,
          mcpFormat: 'jsonc',
          skillsDir: '/home/ghost/.config/opencode/skills',
          skillsDirExists: false,
          managedMcpIds: [],
          managedSkillSlugs: [],
          pathDetected: false,
        },
        {
          toolId: 'agy',
          label: 'Antigravity CLI (AGY)',
          mcpPath: '/home/ghost/.gemini/antigravity/mcp_config.json',
          mcpExists: true,
          mcpFormat: 'json',
          skillsDir: '/home/ghost/.gemini/antigravity/skills',
          skillsDirExists: true,
          managedMcpIds: [],
          managedSkillSlugs: [],
          pathDetected: true,
        },
      ],
      mcps: [
        {
          id: 'notion-mcp',
          name: 'Notion 知识库',
          transport: 'http',
          enabled: true,
          tools: ['pi'],
        },
      ],
      skills: [
        {
          id: 'sk_1',
          slug: 'code-audit',
          name: '代码安全审计',
          description: '执行静态安全检查与依赖漏洞复核',
          scope: 'both',
          enabled: true,
          enabledTools: ['pi'],
        },
      ],
      policy: providerPolicy,
      proxyCapabilities,
      lastSyncedAt: '2026-12-08T09:50:00.000Z',
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url, method, body: parsedBody })

      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/tools/status')) {
        return jsonRes({
          checkedAt: '2026-12-08T12:00:00.000Z',
          tools: [
            {
              id: 'claude-code',
              name: 'Claude Code',
              runnerId: 'claude-code',
              description: 'Anthropic CLI',
              color: '#D97757',
              bin: 'claude',
              pkg: '@anthropic-ai/claude-code',
              installed: true,
              version: '2.1.0',
              configured: true,
              configHint: '~/.claude',
              releases: [],
            },
            {
              id: 'codex',
              name: 'OpenAI Codex',
              runnerId: 'codex',
              description: 'Codex CLI',
              color: '#10A37F',
              bin: 'codex',
              pkg: '@openai/codex',
              installed: true,
              version: '0.9.0',
              configured: false,
              configHint: '~/.codex',
              releases: [],
            },
            {
              id: 'pi-cli',
              name: 'Pi CLI',
              runnerId: 'pi',
              description: 'Pi CLI',
              color: '#4C8DFF',
              bin: 'pi',
              pkg: '@mariozechner/pi-coding-agent',
              installed: true,
              version: '1.6.0',
              configured: true,
              configHint: '~/.pi',
              releases: [],
            },
            {
              id: 'opencode',
              name: 'OpenCode',
              runnerId: 'opencode',
              description: 'OpenCode CLI',
              color: '#8B5CF6',
              bin: 'opencode',
              pkg: 'opencode-ai',
              installed: false,
              configured: false,
              configHint: '~/.config/opencode',
              releases: [],
            },
            {
              id: 'agy',
              name: 'Antigravity (AGY)',
              runnerId: 'agy',
              description: 'AGY CLI',
              color: '#38BDF8',
              bin: 'agy',
              pkg: 'antigravity-cli',
              installKind: 'binary',
              installed: true,
              version: '0.9.5',
              configured: true,
              configHint: '~/.gemini/antigravity',
              releases: [],
            },
          ],
        })
      }

      if (url.startsWith('api/tools/sync/state')) {
        return jsonRes({ ...syncState, policy: providerPolicy, proxyCapabilities })
      }

      if (url === 'api/tools/assignments' && method === 'PUT') {
        if (Array.isArray(parsedBody?.mcps)) {
          for (const patch of parsedBody.mcps) {
            const target = syncState.mcps.find(m => m.id === patch.id)
            if (target) target.tools = [...patch.tools]
          }
        }
        if (Array.isArray(parsedBody?.skills)) {
          for (const patch of parsedBody.skills) {
            const target = syncState.skills.find(s => s.id === patch.id)
            if (target) target.enabledTools = [...patch.enabledTools]
          }
        }
        return jsonRes({ ...syncState, policy: providerPolicy, proxyCapabilities })
      }

      if (url === 'api/tools/sync/preview' && method === 'POST') {
        return jsonRes({
          ok: true,
          warnings: [],
          items: [
            {
              toolId: 'codex',
              kind: 'mcp',
              targetPath: '/home/ghost/.codex/config.toml',
              action: 'update',
              added: ['notion-mcp'],
              removed: [],
              diff: '--- a/config.toml\n+++ b/config.toml\n # 保留原有用户注释\n+[mcp_servers.notion-mcp]\n+url = "https://mcp.example.com"',
            },
            {
              toolId: 'claude-code',
              kind: 'skill',
              targetPath: '/home/ghost/.claude/skills/code-audit/SKILL.md',
              action: 'create',
              added: ['code-audit'],
              removed: [],
              diff: '--- a/SKILL.md\n+++ b/SKILL.md\n+# 代码安全审计',
            },
          ],
        })
      }

      if (url === 'api/tools/sync' && method === 'POST') {
        return jsonRes({
          ok: true,
          syncedAt: '2026-12-08T12:10:00.000Z',
          results: [
            {
              toolId: 'codex',
              ok: true,
              mcpUpdated: true,
              skillsWritten: ['code-audit'],
              skillsRemoved: [],
              backupPaths: ['/home/ghost/.codex/config.toml.ghosyn.bak'],
              warnings: [],
            },
            {
              toolId: 'claude-code',
              ok: true,
              mcpUpdated: false,
              skillsWritten: ['code-audit'],
              skillsRemoved: [],
              backupPaths: [],
              warnings: [],
            },
          ],
          state: { ...syncState, policy: providerPolicy, proxyCapabilities },
        })
      }

      if (url === 'api/tools/proxy-probe' && method === 'POST') {
        proxyCapabilities = {
          ...proxyCapabilities,
          'claude-code': {
            toolId: 'claude-code',
            mitmSupported: false,
            baseUrlEnvSupported: true,
            preferredStrategy: 'env_baseurl_gateway',
            testedAt: '2026-12-08T12:12:00.000Z',
            reason: '实测证书固定拒绝自签 CA，已切换为 ANTHROPIC_BASE_URL 网关回退',
          },
        }
        return jsonRes({
          ok: true,
          testedAt: '2026-12-08T12:12:00.000Z',
          capabilities: proxyCapabilities,
          results: [
            {
              toolId: 'pi',
              installed: true,
              binPath: '/usr/local/bin/pi',
              mitmChannel: { ok: true, status: 200, intercepted: true, upstreamModel: 'deepseek-chat', latencyMs: 42 },
              baseUrlChannel: { ok: true, status: 200, gatewayReached: true, latencyMs: 18 },
              capability: proxyCapabilities.pi,
            },
            {
              toolId: 'claude-code',
              installed: true,
              binPath: '/usr/local/bin/claude',
              mitmChannel: { ok: false, error: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', latencyMs: 31 },
              baseUrlChannel: { ok: true, status: 200, gatewayReached: true, latencyMs: 21 },
              capability: proxyCapabilities['claude-code'],
            },
          ],
        })
      }

      if (url === 'api/tools/provider-policy' && method === 'GET') {
        return jsonRes({ policy: providerPolicy, proxyCapabilities })
      }

      if (url === 'api/tools/provider-policy' && method === 'PUT') {
        providerPolicy = { ...parsedBody, updatedAt: '2026-12-08T12:15:00.000Z' }
        return jsonRes({ ok: true, policy: providerPolicy, proxyCapabilities })
      }

      if (url.startsWith('api/settings/models')) {
        return jsonRes({
          routing: { worker: { provider: 'relay-anthropic', model: 'claude-sonnet-custom' }, autoSelect: false, assessor: { enabled: false } },
          providers: [
            {
              id: 'relay-anthropic',
              name: 'Anthropic 中转网关',
              api: 'anthropic-messages',
              baseUrl: 'https://relay.example.com',
              enabled: true,
              models: [{ id: 'claude-sonnet-custom', label: 'Claude Sonnet Custom' }],
            },
            {
              id: 'relay-openai',
              name: 'OpenAI 兼容聚合网关',
              api: 'openai-responses',
              baseUrl: 'https://openai-relay.example.com/v1',
              enabled: true,
              models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
            },
          ],
        })
      }

      if (url.startsWith('api/models/health')) {
        return jsonRes({ items: [] })
      }

      if (url.startsWith('api/models')) {
        return jsonRes({ items: [] })
      }

      return jsonRes({})
    }) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('AiToolsPage 支持跨工具逐个勾选 MCP/SKILL、保存、Diff 预览、执行同步与本地代理实测', async () => {
    render(
      <>
        <AiToolsPage />
        <ToastHost />
        <DialogHost />
      </>,
    )

    // 等待同步矩阵渲染完成
    expect(await screen.findByText('Notion 知识库')).toBeTruthy()
    expect(screen.getByText('代码安全审计')).toBeTruthy()

    // 1. 勾选 MCP 到 codex、取消勾选 pi；勾选 SKILL 到 claude-code
    const mcpCodex = screen.getByLabelText('MCP Notion 知识库 应用到 codex') as HTMLInputElement
    const mcpPi = screen.getByLabelText('MCP Notion 知识库 应用到 pi') as HTMLInputElement
    const skillClaude = screen.getByLabelText('SKILL 代码安全审计 应用到 claude-code') as HTMLInputElement

    expect(mcpPi.checked).toBe(true)
    expect(mcpCodex.checked).toBe(false)
    expect(skillClaude.checked).toBe(false)

    fireEvent.click(mcpCodex)
    fireEvent.click(mcpPi)
    fireEvent.click(skillClaude)

    expect(mcpCodex.checked).toBe(true)
    expect(mcpPi.checked).toBe(false)
    expect(skillClaude.checked).toBe(true)

    // 2. 点击「保存勾选」，触发 PUT /api/tools/assignments
    fireEvent.click(screen.getByRole('button', { name: '保存勾选' }))

    await waitFor(() => {
      const assignReq = requests.find(r => r.url === 'api/tools/assignments' && r.method === 'PUT')
      expect(assignReq).toBeTruthy()
      expect(assignReq?.body).toEqual({
        mcps: [{ id: 'notion-mcp', tools: ['codex'] }],
        skills: [{ id: 'sk_1', enabledTools: ['pi', 'claude-code'] }],
      })
    })

    // 3. 点击「预览配置变更」，触发 POST /api/tools/sync/preview 并展示保留注释 Diff
    fireEvent.click(screen.getByRole('button', { name: '预览配置变更' }))
    expect(await screen.findByText(/# 保留原有用户注释/)).toBeTruthy()
    expect(screen.getByText(/\[mcp_servers\.notion-mcp\]/)).toBeTruthy()

    // 4. 点击「立即同步到各工具」，触发 POST /api/tools/sync 并展示 .ghosyn.bak 备份反馈
    fireEvent.click(screen.getByRole('button', { name: '立即同步到各工具' }))
    expect(await screen.findByText(/跨工具同步已完成/)).toBeTruthy()
    expect(screen.getByText(/\/home\/ghost\/\.codex\/config\.toml\.ghosyn\.bak/)).toBeTruthy()

    // 5. 点击「运行本地代理转发测试」，触发 POST /api/tools/proxy-probe 并渲染实测明细
    fireEvent.click(screen.getByRole('button', { name: '运行本地代理转发测试' }))
    expect(await screen.findByText(/实测证书固定拒绝自签 CA/)).toBeTruthy()
    expect(screen.getByText(/UNABLE_TO_VERIFY_LEAF_SIGNATURE/)).toBeTruthy()
    expect(screen.getByText(/已拦截官方域名/)).toBeTruthy()
  })

  it('Settings 模型页清晰区分「官方账号登录」与「系统三方服务商」双模式，支持分工具覆盖、modelOverride 与保存', async () => {
    location.hash = '#/settings/models'
    render(
      <>
        <Settings />
        <ToastHost />
        <DialogHost />
      </>,
    )

    // 确认两种模式说明清晰可见
    const officialRadio = await screen.findByRole('radio', { name: /官方账号登录/ })
    const thirdPartyRadio = screen.getByRole('radio', { name: /系统三方服务商/ })
    expect(officialRadio.getAttribute('aria-checked')).toBe('true')
    expect(thirdPartyRadio.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/直接使用各 CLI 工具原生的官方账号 \/ OAuth 授权与官方额度/)).toBeTruthy()

    // 切换全局默认模式为「系统三方服务商」并选定默认服务商
    fireEvent.click(thirdPartyRadio)
    expect(thirdPartyRadio.getAttribute('aria-checked')).toBe('true')

    const defaultProviderSel = await screen.findByLabelText('全局默认三方服务商') as HTMLSelectElement
    fireEvent.change(defaultProviderSel, { target: { value: 'relay-anthropic' } })

    // 针对 claude-code 配置显式三方服务商 + modelOverride 模型映射
    const claudeModeSel = screen.getByLabelText('Claude Code CLI 接入模式') as HTMLSelectElement
    fireEvent.change(claudeModeSel, { target: { value: 'third_party' } })

    const claudeProviderSel = await screen.findByLabelText('Claude Code CLI 三方服务商') as HTMLSelectElement
    fireEvent.change(claudeProviderSel, { target: { value: 'relay-anthropic' } })

    // 添加一条模型覆写映射
    const addMapBtns = screen.getAllByRole('button', { name: /添加映射/ })
    // claude-code 是第 2 个卡片（索引 1：pi=0, claude-code=1）
    fireEvent.click(addMapBtns[0]!)
    const fromInput = await screen.findByLabelText('Claude Code CLI 原模型名 1')
    const toInput = screen.getByLabelText('Claude Code CLI 目标模型名 1')
    fireEvent.change(fromInput, { target: { value: 'claude-sonnet-4-5' } })
    fireEvent.change(toInput, { target: { value: 'claude-sonnet-custom' } })

    // 针对 codex 显式绑定 OpenAI 兼容服务商
    const codexModeSel = screen.getByLabelText('OpenAI Codex CLI 接入模式') as HTMLSelectElement
    fireEvent.change(codexModeSel, { target: { value: 'third_party' } })
    const codexProviderSel = await screen.findByLabelText('OpenAI Codex CLI 三方服务商') as HTMLSelectElement
    fireEvent.change(codexProviderSel, { target: { value: 'relay-openai' } })

    // 保存策略，校验 PUT /api/tools/provider-policy 请求体
    fireEvent.click(screen.getByRole('button', { name: '保存服务商策略' }))

    await waitFor(() => {
      const saveReq = requests.find(r => r.url === 'api/tools/provider-policy' && r.method === 'PUT')
      expect(saveReq).toBeTruthy()
      expect(saveReq?.body).toMatchObject({
        defaultMode: 'third_party',
        defaultProviderId: 'relay-anthropic',
        tools: {
          'claude-code': {
            mode: 'third_party',
            providerId: 'relay-anthropic',
            modelOverride: {
              'claude-sonnet-4-5': 'claude-sonnet-custom',
            },
          },
          codex: {
            mode: 'third_party',
            providerId: 'relay-openai',
          },
        },
      })
    })
  })
})
