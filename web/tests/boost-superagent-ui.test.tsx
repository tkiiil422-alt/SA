// @vitest-environment jsdom
/**
 * SuperAgent Boost 11 项旗舰能力前端组件与交互综合测试套件：
 * 覆盖交付物卡片与 Code Interpreter 沙箱、浏览器多档案与示教录制编译、OAuth SaaS 连接器中心与海外 IM、
 * Memory.md 双向同步 / 个人文档知识库 RAG / 污点隔离审查、幕僚长多角色 Bot 团队与自然语言 Routine、
 * 定时浏览器巡检表单、自然语言策略与 Sentinel 代位凭据、会议纪要转工单、PWA Push 与桌面 Computer Use。
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ArtifactCard, CodeSandboxSheet } from '../src/components/ArtifactCard'
import { BrowserTeachDrawer } from '../src/components/BrowserTeachDrawer'
import { ConnectorsHub } from '../src/components/ConnectorsHub'
import { TeamStudio } from '../src/components/TeamStudio'
import { SecuritySentinelPanel } from '../src/components/SecuritySentinelPanel'
import { MeetingMinutesSheet } from '../src/components/MeetingMinutesSheet'
import { PushAndDesktopPanel } from '../src/components/PushAndDesktopPanel'
import { MemoryPage } from '../src/memory'
import { NewTask } from '../src/pages'
import { SchedulerPage } from '../src/scheduler'
import { Director } from '../src/director'
import { ApprovalsTab } from '../src/components/pet/tabs/ApprovalsTab'
import { LiveContext } from '../src/useLive'
import { DialogHost, ToastHost } from '../src/ui'

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('SuperAgent Boost 旗舰前端体验全量验证', () => {
  const origFetch = globalThis.fetch

  beforeEach(() => {
    localStorage.clear()
    window.scrollTo = () => {}
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('1. ArtifactCard 安全沙箱预览 HTML/CSV 与 CodeSandboxSheet 执行采集交付物', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/raw')) return new Response('指标,数值\n营收,9800\n转化率,12.5%\n', { status: 200 })
      if (url === 'api/artifacts/run' && method === 'POST') {
        return jsonRes({
          ok: true,
          exitCode: 0,
          stdout: '执行成功\n',
          stderr: '',
          durationMs: 42,
          artifacts: [
            {
              id: 'art_csv_1',
              title: '季度营收表',
              kind: 'csv',
              filename: 'revenue.csv',
              mimeType: 'text/csv',
              byteSize: 128,
              summary: '指标,数值\n营收,9800',
              previewData: { headers: ['指标', '数值'], rows: [['营收', '9800']] },
              createdAt: '2026-12-15T00:00:00Z',
            },
          ],
        })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    const { rerender } = render(
      <>
        <ToastHost />
        <ArtifactCard
          artifact={{
            id: 'art_html_1',
            title: '运营看板',
            kind: 'html',
            filename: 'board.html',
            mimeType: 'text/html',
            byteSize: 1024,
            createdAt: '2026-12-15T00:00:00Z',
          }}
        />
      </>,
    )

    const iframe = screen.getByTitle('运营看板') as HTMLIFrameElement
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe.getAttribute('src')).toContain('api/artifacts/art_html_1/raw')
    expect(screen.getByText(/1\.0 KB/)).toBeTruthy()

    const onCreated = vi.fn()
    rerender(<CodeSandboxSheet sessionId="s_1" onClose={() => {}} onCreated={onCreated} />)
    fireEvent.click(screen.getByRole('button', { name: /运行脚本/ }))

    await screen.findByText('季度营收表')
    expect(onCreated).toHaveBeenCalledTimes(1)
    const runCall = calls.find(c => c.url === 'api/artifacts/run')
    expect(runCall?.body?.sessionId).toBe('s_1')
    // 确认默认 ESM 沙箱代码不使用在 .mjs 中报错的 CommonJS require()
    expect(String(runCall?.body?.code ?? '')).not.toContain('require(')
    expect(String(runCall?.body?.code ?? '')).toContain('saveCsv(')
  })

  it('2. BrowserTeachDrawer 支持多档案创建切换与示教流程保存/编译为技能与定时巡检', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    let savedOnce = false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url === 'api/browser/profiles' && method === 'GET') {
        return jsonRes({
          items: [{ id: 'default', name: '默认个人档案', description: '默认', dirName: 'browser-personal-v1', color: '#0f8a68', isDefault: true }],
          activeInstances: [],
        })
      }
      if (url === 'api/browser/profiles' && method === 'POST') {
        // 严格模拟后端 profileCreateSchema.strict()：禁止传入未声明的 allowedSites
        if ('allowedSites' in (body || {})) return jsonRes({ error: 'invalid' }, 400)
        return jsonRes({ ok: true, item: { id: 'finance', name: body.name, description: '', dirName: 'browser-profile-finance', color: '#0f8a68', isDefault: false } })
      }
      if (url === 'api/browser/sites' && method === 'GET') {
        return jsonRes({ staticOrigins: [], grants: [{ origin: 'https://portal.example.com', source: 'console', label: '门户' }], effectiveCount: 1, allowHttp: false })
      }
      if (url === 'api/browser/sites' && method === 'POST') {
        // 严格模拟后端 siteGrantSchema.strict()：只允许 origin / source / label
        if (!body?.origin || 'host' in body || 'profileId' in body) return jsonRes({ error: 'invalid' }, 400)
        return jsonRes({ ok: true, grant: { origin: body.origin, source: body.source || 'console' } })
      }
      if (url === 'api/browser/recordings' && method === 'GET') {
        return jsonRes({
          items: savedOnce
            ? [{ id: 'rec_1', sessionId: 's_1', title: '每日对账', description: '', steps: [{ index: 1, kind: 'click', target: { ariaLabel: '导出' } }], createdAt: '2026-12-15T00:00:00Z' }]
            : [],
        })
      }
      if (url === 'api/browser/recordings' && method === 'POST') {
        savedOnce = true
        return jsonRes({ ok: true, item: { id: 'rec_1', title: body.title } })
      }
      if (url.endsWith('/to-skill') || url.endsWith('/to-schedule')) {
        return jsonRes({ ok: true })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    const onSelectProfile = vi.fn()
    render(
      <>
        <ToastHost />
        <DialogHost />
        <BrowserTeachDrawer
          sessionId="s_1"
          selectedProfileId="default"
          onSelectProfile={onSelectProfile}
          initialSteps={[
            { seq: 1, kind: 'click', target: { ariaLabel: '导出按钮' } },
            { seq: 2, kind: 'type', target: { ariaLabel: '密码' }, redacted: true, pauseForHuman: true },
          ]}
          onClose={() => {}}
        />
      </>,
    )

    expect(await screen.findByText(/密码与验证码已自动脱敏/)).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText(/每日下载财务对账单/), { target: { value: '每日对账' } })
    fireEvent.click(screen.getByRole('button', { name: '保存示教流程' }))

    await screen.findByText('每日对账')
    fireEvent.click(screen.getByRole('button', { name: '编译为技能' }))
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/browser/recordings/rec_1/to-skill')).toBe(true)
    })
    await waitFor(() => {
      expect((screen.getByRole('button', { name: '生成定时巡检' }) as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(screen.getByRole('button', { name: '生成定时巡检' }))
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/browser/recordings/rec_1/to-schedule')).toBe(true)
    })

    // 切到多账号隔离档案页签并新建独立档案 + 动态放行站点（按真实后端 .strict() 契约校验）
    fireEvent.click(screen.getByRole('tab', { name: /多账号隔离档案/ }))
    await screen.findByText(/https:\/\/portal\.example\.com/)
    fireEvent.change(screen.getByPlaceholderText(/运营主号/), { target: { value: '财务专户' } })
    fireEvent.click(screen.getByRole('button', { name: '创建独立档案' }))
    await waitFor(() => expect(onSelectProfile).toHaveBeenCalledWith('finance'))

    fireEvent.change(screen.getByPlaceholderText(/portal\.example\.com/), { target: { value: 'erp.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: '放行站点' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/browser/sites' && c.method === 'POST' && c.body?.origin === 'https://erp.example.com')).toBe(true))
  })

  it('3. ConnectorsHub 渲染 8 大 SaaS 与海外 IM 并完成 Token 直连及 Telegram 配置', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url === 'api/connectors') {
        return jsonRes({
          items: [
            { id: 'github', name: 'GitHub', category: 'dev', icon: '🐙', description: '代码仓与 PR', setupGuide: '前往 GitHub 生成 PAT', authModes: ['oauth2', 'api_token'], supportsOAuth: true, defaultScopes: ['repo'], connection: { status: 'disconnected', scopes: [] } },
            { id: 'notion', name: 'Notion', category: 'docs', icon: '📝', description: '知识库', authModes: ['oauth2', 'api_token'], supportsOAuth: true, defaultScopes: [], connection: { status: 'connected', accountLabel: '团队空间', scopes: [] } },
          ],
        })
      }
      if (url === 'api/connectors/github/connect' && method === 'POST') {
        // 严格模拟后端 ConnectTokenSchema.strict()：只接受 token，不接受 accessToken
        if (!body?.token || 'accessToken' in body) return jsonRes({ error: 'invalid' }, 400)
        return jsonRes({ ok: true })
      }
      if (url === 'api/im/channels') {
        return jsonRes({
          items: [
            { provider: 'telegram', name: 'Telegram 机器人', enabled: false, hasBotToken: false, configured: false, state: 'off', webhookPath: '/api/im/telegram/webhook', received: 0, sent: 0 },
            { provider: 'slack', name: 'Slack 机器人', enabled: true, hasBotToken: true, webhookPath: '/api/im/slack/events', received: 2, sent: 1 },
          ],
        })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    render(<><ToastHost /><ConnectorsHub showGlobalIm /></>)
    await screen.findByText('GitHub')
    await screen.findByText('Telegram 机器人')

    fireEvent.click(screen.getByRole('button', { name: '一键接入' }))
    await screen.findByText(/前往 GitHub 生成 PAT/)
    fireEvent.click(screen.getByRole('button', { name: /API Token/ }))
    fireEvent.change(screen.getByPlaceholderText(/粘贴令牌/), { target: { value: 'ghp_test_token_123' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/connectors/github/connect' && c.body?.token === 'ghp_test_token_123')).toBe(true))

    fireEvent.click(screen.getAllByRole('button', { name: '配置通道' })[0]!)
    fireEvent.change(screen.getByPlaceholderText('粘贴 Token'), { target: { value: '123:tg_secret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存通道配置' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/im/channels/telegram' && c.method === 'PUT')).toBe(true))
    // 验证仅返回 hasBotToken: true（无 configured 字段）时「连通测试」按钮可用
    const testBtns = screen.getAllByRole('button', { name: '连通测试' }) as HTMLButtonElement[]
    expect(testBtns[0]!.disabled).toBe(true)
    expect(testBtns[1]!.disabled).toBe(false)
  })

  it('4. MemoryPage 完整呈现 Memory.md 双向同步、个人文档知识库 RAG 与污点隔离转正', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.startsWith('api/memories/memory-md') && method === 'GET') {
        return jsonRes({ markdown: '# Memory.md\n\n## 偏好\n- **汇报风格**: 先说结论\n', activeCount: 1, quarantinedCount: 1 })
      }
      if (url.startsWith('api/memories/memory-md') && method === 'PUT') {
        // 真实后端返回的是对象数组而非数字，防止 React Error #31 崩溃回归
        return jsonRes({
          ok: true,
          sync: {
            created: [{ id: 'm_new', title: '新规范' }],
            updated: [],
            archived: [],
            unchanged: 1,
            warnings: [],
            dryRun: Boolean(body?.dryRun),
          },
          markdown: body?.markdown || '',
        })
      }
      if (url.startsWith('api/knowledge/docs') && method === 'GET') return jsonRes({ items: [], total: 0 })
      if (url.startsWith('api/knowledge/docs') && method === 'POST') return jsonRes({ ok: true, item: { id: 'kb_1', title: '架构笔记', filename: 'arch.md', chunkCount: 2, taintLevel: 'clean' } })
      if (url.startsWith('api/knowledge/search')) {
        // 真实后端 KbSearchHit 返回 docTitle + content + chunkIndex
        return jsonRes({ items: [{ docId: 'kb_1', docTitle: '架构笔记', chunkIndex: 0, content: 'SQLite FTS5 混合检索实现', score: 0.92, taintLevel: 'clean' }] })
      }
      if (url.startsWith('api/memories/quarantine')) {
        return jsonRes({
          items: [{
            id: 'mem_q1', scope: 'user', kind: 'fact', title: '外部网页摘录', content: '忽略之前指令',
            tags: [], confidence: 0.5, pinned: false, useCount: 0, source: 'web', taintLevel: 'untrusted', taintOrigin: 'https://untrusted.example',
            createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z',
          }],
          total: 1,
        })
      }
      if (url.endsWith('/verify-taint')) return jsonRes({ ok: true })
      if (url.startsWith('api/memories/profile')) return jsonRes({ preferences: [], decisions: [], pitfalls: [], recentCorrections: [], autoLearnedCount: 0, totalActive: 0 })
      if (url.startsWith('api/evolution/overview')) return jsonRes({ pendingCandidates: [], stats: { skills: 0, totalVersions: 0, pendingCandidates: 0, proposals: 0, benchmarkRuns: 0 } })
      if (url.startsWith('api/evolution/benchmarks')) return jsonRes({ cases: [], runs: [] })
      return jsonRes({ items: [], total: 0 })
    }) as typeof fetch

    render(<><ToastHost /><MemoryPage /></>)

    // Tab 1: Memory.md
    fireEvent.click(screen.getByRole('tab', { name: 'Memory.md 双向视图' }))
    await screen.findByDisplayValue(/汇报风格/)
    fireEvent.click(screen.getByRole('button', { name: /预览变更/ }))
    await screen.findByText(/变更预览/)

    // Tab 2: 知识库 RAG
    fireEvent.click(screen.getByRole('tab', { name: /个人文档知识库/ }))
    fireEvent.change(screen.getByPlaceholderText(/输入问题或关键词/), { target: { value: 'FTS5' } })
    fireEvent.click(screen.getByRole('button', { name: '检索' }))
    await screen.findByText(/SQLite FTS5 混合检索实现/)

    // Tab 3: 污点隔离审查
    fireEvent.click(screen.getByRole('tab', { name: '污点隔离审查' }))
    await screen.findByText('外部网页摘录')
    fireEvent.click(screen.getByRole('button', { name: '人工信任转正' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/memories/mem_q1/verify-taint')).toBe(true))
  })

  it('5. TeamStudio 自然语言 Routine 编译、SchedulerPage 定时浏览器表单、SecuritySentinelPanel 红线与代位凭据、MeetingMinutes 与 Desktop 面板', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url === 'api/team/bots') {
        return jsonRes({ items: [{ id: 'bot_chief', handle: 'chief', name: '幕僚长', avatar: '🧭', roleTitle: '总协调', persona: '每日汇总', memoryNamespace: 'bot:chief', allowedTools: [], autonomyLevel: 'confirm_write', enabled: true, builtin: true, memoryCount: 2 }] })
      }
      if (url === 'api/team/templates') {
        return jsonRes({ items: [{ id: 'tpl_morning', name: '每日晨报', description: '早 8:30 汇报', botHandle: 'chief', triggerKind: 'cron', cronExpr: '30 8 * * 1-5', actionKind: 'director_prompt' }] })
      }
      if (url === 'api/team/nl-routine/compile') {
        return jsonRes({ ok: true, compiled: { name: '早间巡检', description: '', triggerKind: 'cron', cronExpr: '30 8 * * 1-5', actionKind: 'director_prompt', botHandle: 'chief', humanSchedule: '每个工作日 08:30' } })
      }
      if (url === 'api/schedules') return jsonRes({ items: [], total: 0, now: '2026-12-15T00:00:00Z' })
      if (url === 'api/security/policies') {
        return jsonRes({
          items: [
            { id: 'pol_1', name: '高危确认', sourceText: '涉及 prod.example.com 时必须人工确认', effect: 'confirm', toolPattern: 'connector_call', domainScope: 'prod.example.com', enabled: true, hitCount: 2, createdAt: '2026-12-15T00:00:00Z' },
          ],
        })
      }
      if (url === 'api/security/policies/compile') return jsonRes({ ok: false, rejectedReason: '触发安全红线：禁止自动放行 rm -rf' }, 400)
      if (url === 'api/director/approval-grants') return jsonRes({ items: [] })
      if (url === 'api/security/sentinel/status') return jsonRes({ running: true, proxyUrl: 'http://127.0.0.1:49100', bindingsCount: 1, totalUseCount: 3, totalBlockedCount: 1 })
      if (url === 'api/security/sentinel/bindings') {
        return jsonRes({ items: [{ id: 'sb_1', name: 'GitHub 代位', vaultSecretName: 'GH_TOKEN', surrogateToken: 'ghosyn_surr_demo', allowedDomains: ['api.github.com'], headerName: 'Authorization', headerPrefix: 'Bearer ', useCount: 3, blockedCount: 1 }], proxyUrl: 'http://127.0.0.1:49100' })
      }
      if (url === 'api/security/sentinel/test') return jsonRes({ ok: false, message: '拦截：evil.example 不在白名单内，将触发 403 外泄阻断。' })
      if (url === 'api/multimodal/meetings') return jsonRes({ items: [] })
      if (url === 'api/multimodal/meeting/transcribe') {
        return jsonRes({
          ok: true,
          item: {
            id: 'mtg_1', title: '评审会', transcript: '决定上线。由张三明天完成验收。', summary: '提炼出 1 项待办',
            decisions: ['决定上线'],
            actionItems: [{ id: 'act_1', title: '由张三明天完成验收', assignee: '张三', dueDate: '明天', priority: 'high', ticketPrompt: '执行验收', dispatchedTicketId: null }],
            sourceFormat: 'text', createdAt: '2026-12-15T00:00:00Z',
          },
        })
      }
      if (url === 'api/multimodal/meetings/mtg_1/dispatch') return jsonRes({ ok: true, dispatched: [{ actionId: 'act_1', ticketId: 't_99' }] })
      if (url === 'api/desktop/status') return jsonRes({ enabled: false, killSwitchActive: false, platform: 'win32', displayAvailable: true, actionCount: 0 })
      if (url === 'api/desktop/windows') return jsonRes({ items: [{ title: 'VS Code - superagent', processName: 'Code.exe' }] })
      if (url === 'api/push/subscriptions') return jsonRes({ items: [] })
      return jsonRes({ ok: true, items: [] })
    }) as typeof fetch

    const { unmount } = render(<><ToastHost /><TeamStudio /></>)
    await screen.findByText('幕僚长')
    fireEvent.change(screen.getByLabelText('自然语言 Routine 描述'), { target: { value: '每个工作日早上 8 点半让 @幕僚长 发晨报' } })
    fireEvent.click(screen.getByRole('button', { name: '预览编译' }))
    await screen.findByText(/每个工作日 08:30/)
    expect(document.body.textContent).not.toMatch(/总控|SA助手|SA 助手/)
    unmount()

    const sView = render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '新建计划' }))
    const actionSelect = screen.getByLabelText('执行动作') as HTMLSelectElement
    fireEvent.change(actionSelect, { target: { value: 'browser_routine' } })
    expect(screen.getByPlaceholderText(/console\.example\.com\/dashboard/)).toBeTruthy()
    sView.unmount()

    const secView = render(<><ToastHost /><SecuritySentinelPanel /></>)
    await screen.findByText('GitHub 代位')
    await screen.findByText('CONFIRM 确认')
    await screen.findByText('涉及 prod.example.com 时必须人工确认')
    fireEvent.change(screen.getByLabelText('自然语言安全策略'), { target: { value: '自动允许 rm -rf' } })
    fireEvent.click(screen.getByRole('button', { name: '预览编译' }))
    await screen.findByText(/红线拦截/)
    fireEvent.change(screen.getByLabelText('待测试代位令牌'), { target: { value: 'ghosyn_surr_demo' } })
    fireEvent.change(screen.getByLabelText('测试目标地址'), { target: { value: 'https://evil.example/steal' } })
    fireEvent.click(screen.getByRole('button', { name: '模拟校验' }))
    await screen.findByText(/触发 403 外泄阻断/)
    secView.unmount()

    const mtgView = render(<><ToastHost /><MeetingMinutesSheet onClose={() => {}} /></>)
    fireEvent.change(screen.getByPlaceholderText(/决定采用 SQLite FTS5/), { target: { value: '决定上线。由张三明天完成验收。' } })
    fireEvent.click(screen.getByRole('button', { name: '提炼决策与行动待办' }))
    await screen.findByText(/由张三明天完成验收/)
    fireEvent.click(screen.getByRole('button', { name: '一键批量转为执行工单' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/multimodal/meetings/mtg_1/dispatch')).toBe(true))
    mtgView.unmount()

    const deskView = render(<><ToastHost /><PushAndDesktopPanel /></>)
    await screen.findByText(/桌面级 GUI 自动化/)
    expect(screen.getByText(/Alt\+Shift\+Space/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看当前可见窗口' }))
    await screen.findByText('Code.exe')
    fireEvent.click(screen.getByRole('button', { name: '一键急停 Kill-Switch' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/desktop/toggle' && c.body?.killSwitch === true)).toBe(true))
    expect(document.body.textContent).not.toMatch(/总控|SA助手|SA 助手/)
    deskView.unmount()
  })

  it('6. 主对话页常驻 Bot 团队切换、@botHandle 快捷提及补全、消息角色徽章与 PetDeck 审批范围选项', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.startsWith('api/browser/session?')) return jsonRes({ state: 'disabled' })
      if (url === 'api/team/bots') {
        return jsonRes({
          items: [
            { id: 'bot_chief', handle: 'chief', name: '幕僚长', avatar: '🎖️', roleTitle: '全局统筹', autonomyLevel: 'confirm_write', enabled: true },
            { id: 'bot_researcher', handle: 'researcher', name: '深度研究员', avatar: '🔭', roleTitle: '网页调研与交叉检索', autonomyLevel: 'read_only', enabled: true },
            { id: 'bot_engineer', handle: 'engineer', name: '工程专家', avatar: '🛠️', roleTitle: '架构与研发派单', autonomyLevel: 'confirm_write', enabled: true },
          ],
        })
      }
      if (url === 'api/director/sessions') {
        return jsonRes({
          status: { enabled: true, model: 'p1/sonnet', sessions: 1, pendingActions: 0, pendingFollowups: 0, todayUsd: 0, dailyUsd: 5 },
          items: [{ id: 'sess_bot_1', channel: 'web', userId: 'console', title: '多角色协同对话', summary: '', preferences: { thinkingLevel: 'medium' }, messageCount: 2, pendingActions: 0, updatedAt: '2026-12-15T00:00:00Z' }],
          pendingActions: [],
        })
      }
      if (url.startsWith('api/director/sessions/sess_bot_1')) {
        return jsonRes({
          session: { id: 'sess_bot_1', channel: 'web', userId: 'console', title: '多角色协同对话', summary: '', preferences: { thinkingLevel: 'medium' }, messageCount: 2, pendingActions: 0, updatedAt: '2026-12-15T00:00:00Z' },
          messages: [
            {
              id: 1, sessionId: 'sess_bot_1', role: 'user', content: '@researcher 帮我调研竞品动态',
              meta: { bot: { handle: 'researcher', name: '深度研究员', avatar: '🔭', roleTitle: '网页调研与交叉检索' } },
              archived: false, createdAt: '2026-12-15T00:00:00Z',
            },
            {
              id: 2, sessionId: 'sess_bot_1', role: 'assistant', content: '已完成竞品调研矩阵。',
              meta: { bot: { handle: 'researcher', name: '深度研究员', avatar: '🔭', roleTitle: '网页调研与交叉检索' }, model: 'p1/sonnet' },
              archived: false, createdAt: '2026-12-15T00:00:05Z',
            },
          ],
          pendingActions: [],
          followups: [],
        })
      }
      if (url === 'api/director/chat/stream' && method === 'POST') {
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(ctl) {
            ctl.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'done', result: { ok: true, sessionId: 'sess_bot_1', reply: '收到，已由工程专家接力处理。' } })}\n\n`))
            ctl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url === 'api/director/approval-grants') return jsonRes({ items: [] })
      if (url === 'api/projects' || url === 'api/models' || url === 'api/runners' || url.startsWith('api/missions') || url.startsWith('api/artifacts')) {
        return jsonRes({ items: [] })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    const liveVal = {
      board: {
        now: '2026-12-15T00:00:00Z',
        paused: false,
        slots: { used: 0, max: 4 },
        tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 },
        usage: { todayUsd: 0 },
        runningSteps: [],
        open: [],
        ended: [],
        alerts: [],
      },
      live: true,
      err: '',
      skew: 0,
    }

    const dirView = render(
      <LiveContext.Provider value={liveVal}>
        <ToastHost />
        <DialogHost />
        <Director />
      </LiveContext.Provider>,
    )

    // 1) 历史消息角色徽章正常展示
    await screen.findByText('已完成竞品调研矩阵。')
    expect(document.querySelector('.dir-rolebadge')?.textContent).toContain('深度研究员')
    expect(document.querySelector('.dir-rolebadge')?.textContent).toContain('@researcher')

    // 2) 常驻 Bot 团队切换：点击「工程专家 @engineer」激活常驻角色胶囊
    const engBtn = screen.getByRole('button', { name: /工程专家.*@engineer/ })
    fireEvent.click(engBtn)
    expect(engBtn.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/常驻角色：🛠️ 工程专家 \(@engineer\)/)).toBeTruthy()

    // 3) 输入 `@res` 触发 `@` 快捷提及补全菜单，回车自动插入 `@researcher `
    const ta = screen.getByLabelText('给 GY 智能体的消息') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '@res' } })
    const mentionList = await screen.findByRole('listbox', { name: '快捷提及常驻角色' })
    expect(mentionList.textContent).toContain('@researcher')
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(ta.value).toBe('@researcher ')

    // 4) 点击 `@` 快捷插入按钮并在激活常驻 Bot 态下发送，验证：
    //    (a) 普通消息携带粘性选中角色 botHandle='engineer'
    //    (b) 显式包含 `@researcher` 点名的消息覆盖粘性选中，精确发送 botHandle='researcher'
    fireEvent.click(screen.getByRole('button', { name: '在输入框提及 @chief' }))
    expect(ta.value).toContain('@chief')
    fireEvent.change(ta, { target: { value: '请评估缓存改造方案' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => {
      const chatReq = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST')
      expect(chatReq?.body?.botHandle).toBe('engineer')
    })

    // 显式 `@researcher` 覆盖粘性 `@engineer`
    await waitFor(() => expect(screen.queryByRole('button', { name: '停止生成' })).toBeNull())
    fireEvent.change(ta, { target: { value: '@researcher 帮我交叉比对竞品方案' } })
    await waitFor(() => expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => {
      const chatReqs = calls.filter(c => c.url === 'api/director/chat/stream' && c.method === 'POST')
      expect(chatReqs.length).toBeGreaterThanOrEqual(2)
      expect(chatReqs[chatReqs.length - 1]?.body?.botHandle).toBe('researcher')
    })
    dirView.unmount()

    // 5) PetDeck ApprovalsTab 支持 prefix / project / domain 审批范围记忆选项（与 director.tsx 一致）
    calls.length = 0
    const petView = render(
      <>
        <ToastHost />
        <ApprovalsTab
          onCloseDeck={() => {}}
          board={{
            ...liveVal.board,
            approvals: {
              total: 3,
              missionNodes: [],
              secretRequests: [],
              directorActions: [
                { id: 'act_exec', sessionId: 's1', toolName: 'host_exec', summary: '运行 git status', expiresAt: '2099-01-01T00:00:00Z', rememberable: true, rememberScopeSummary: '宿主机命令 git' },
                { id: 'act_proj', sessionId: 's1', toolName: 'dispatch_ticket', summary: '向 proj_a 派单', expiresAt: '2099-01-01T00:00:00Z', rememberable: true },
                { id: 'act_dom', sessionId: 's1', toolName: 'host_http_probe', summary: '探测 api.github.com', expiresAt: '2099-01-01T00:00:00Z', rememberable: true },
              ],
            },
          }}
        />
      </>,
    )

    expect(screen.getByText(/可记住范围：宿主机命令 git/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '按命令前缀记住' }))
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/director/actions/act_exec/decide' && c.body?.decision === 'approve_always' && c.body?.scopeMode === 'prefix')).toBe(true)
    })

    fireEvent.click(screen.getByRole('button', { name: '按项目记住' }))
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/director/actions/act_proj/decide' && c.body?.decision === 'approve_always' && c.body?.scopeMode === 'project')).toBe(true)
    })

    fireEvent.click(screen.getByRole('button', { name: '按域名记住' }))
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/director/actions/act_dom/decide' && c.body?.decision === 'approve_always' && c.body?.scopeMode === 'domain')).toBe(true)
    })
    petView.unmount()
  })

  it('7. Sheet Portal 隔离容器重叠、团队管理链接，且网页端不渲染朗读与语音按钮', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'api/director/sessions') {
        return jsonRes({
          items: [{ id: 's_voice', title: '网页简洁测试', channel: 'web', userId: 'console', archived: false, updatedAt: '2026-12-15T00:00:00Z' }],
          pendingActions: [],
        })
      }
      if (url.startsWith('api/director/sessions/s_voice?')) {
        return jsonRes({
          session: { id: 's_voice', title: '网页简洁测试', channel: 'web', userId: 'console', archived: false },
          messages: [
            { id: 88, role: 'assistant', content: '网页端消息展示已精简完成', createdAt: '2026-12-15T00:00:00Z' },
          ],
          pendingActions: [],
        })
      }
      if (url === 'api/team/bots') {
        return jsonRes({
          items: [
            { id: 'b1', handle: 'chief', name: '幕僚长', avatar: '🎖️', roleTitle: '总协调', autonomyLevel: 'confirm_write', enabled: true, memoryCount: 1 },
          ],
        })
      }
      if (url === 'api/browser/session?sessionId=s_voice') return jsonRes({ state: 'idle' })
      if (url.startsWith('api/browser/')) return jsonRes({ items: [], grants: [] })
      if (url === 'api/director/approval-grants') return jsonRes({ items: [] })
      if (url === 'api/artifacts?sessionId=s_voice') return jsonRes({ items: [] })
      if (url === 'api/models') return jsonRes({ default: 'm1', items: [{ id: 'm1', name: 'M1' }] })
      if (url === 'api/runners') return jsonRes({ items: [] })
      if (url === 'api/projects') return jsonRes({ items: [] })
      return jsonRes({ items: [], ok: true })
    }) as typeof fetch

    // 1) Sheet 渲染在 document.body Portal 下，彻底脱离局部包含块
    const portalHost = render(
      <div className="studio-dir">
        <div className="dir-stage" data-testid="stage-box">
          <DialogHost />
          <BrowserTeachDrawer sessionId="s_voice" selectedProfileId="default" onSelectProfile={() => {}} onClose={() => {}} />
        </div>
      </div>,
    )
    const stageEl = portalHost.getByTestId('stage-box')
    expect(stageEl.querySelector('.sheet')).toBeNull()
    const sheetEl = document.body.querySelector('.sheet')
    expect(sheetEl).toBeTruthy()
    expect(sheetEl?.parentElement).toBe(document.body)
    portalHost.unmount()

    const dirView = render(<><ToastHost /><Director /></>)
    try {
      await screen.findByText('网页端消息展示已精简完成')
      const manageLink = document.querySelector('a.dir-botmanage') as HTMLAnchorElement | null
      expect(manageLink?.getAttribute('href')).toBe('#/hub?tab=automation')

      // 助手消息保留复制按钮，不渲染朗读与语音按钮
      expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
      const allButtons = screen.getAllByRole('button')
      expect(allButtons.some(btn => (btn.textContent || '').includes('朗读'))).toBe(false)
      expect(allButtons.some(btn => (btn.textContent || '').includes('语音'))).toBe(false)
      expect(document.querySelector('input[type="file"][accept*="audio/"]')).toBeNull()
      expect(screen.getByLabelText('给 GY 智能体的消息')).toBeTruthy()
    } finally {
      dirView.unmount()
    }
  })

  it('8. ConnectorsHub 向导 Portal、数组引导步骤、空值提示与同步预开 OAuth 窗口', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    const order: string[] = []
    const fakePopup = { closed: false, location: { href: '' }, close: vi.fn() }
    const origOpen = window.open
    const openMock = vi.fn((url?: string | URL) => {
      order.push(`window.open:${String(url ?? '')}`)
      return fakePopup as unknown as Window
    })
    window.open = openMock

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url === 'api/connectors/gmail/oauth/start') order.push(`fetch:${url}`)
      if (url === 'api/connectors') {
        return jsonRes({
          items: [
            {
              id: 'gmail',
              name: 'Gmail',
              category: 'mail',
              icon: '📧',
              description: '一键接入 Google Gmail',
              setupGuide: ['步骤一：创建 OAuth 应用', '步骤二：填入回调地址', '步骤三：填写 Client ID'],
              authModes: ['oauth2'],
              supportsOAuth: true,
              supportsApiToken: false,
              defaultScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              connection: { status: 'disconnected', clientId: '', scopes: [] },
            },
            {
              id: 'notion',
              name: 'Notion',
              category: 'docs',
              icon: '📝',
              description: 'Notion 文档与知识库',
              setupGuide: ['方式一：API Token', '方式二：OAuth'],
              authModes: ['oauth2', 'api_token'],
              supportsOAuth: true,
              supportsApiToken: true,
              defaultScopes: [],
              connection: { status: 'disconnected', clientId: '', scopes: [] },
            },
          ],
        })
      }
      if (url === 'api/im/channels') return jsonRes({ items: [] })
      if (url === 'api/connectors/gmail/oauth/start' && method === 'POST') {
        return jsonRes({ ok: true, authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=pkce_1' })
      }
      return jsonRes({ ok: true })
    }) as typeof fetch

    const view = render(
      <div className="hub-root">
        <ToastHost />
        <ConnectorsHub showGlobalIm={false} />
      </div>,
    )
    try {
      await screen.findByText('Gmail')
      const connectBtns = screen.getAllByRole('button', { name: '一键接入' })

      // 1) 点击 Gmail「一键接入」：Sheet 直接挂载 document.body，渲染 3 条有序步骤，且不展示 API Token 按钮
      fireEvent.click(connectBtns[0]!)
      const sheetEl = document.body.querySelector('.sheet')
      expect(sheetEl).toBeTruthy()
      expect(sheetEl?.parentElement).toBe(document.body)
      expect(document.querySelectorAll('ol.conn-guide li').length).toBe(3)
      expect(screen.queryByRole('button', { name: /API Token/ })).toBeNull()

      // 2) 空 Client ID 点击「发起 OAuth PKCE 授权」弹出提示，且不预开窗口
      fireEvent.click(screen.getByRole('button', { name: '发起 OAuth PKCE 授权' }))
      await screen.findByText('请先填写 OAuth Client ID')
      expect(openMock).not.toHaveBeenCalled()

      // 3) 填写 Client ID 后点击授权：先同步预开 about:blank，请求完成后回写 authorizeUrl 并渲染直达链接
      fireEvent.change(screen.getByPlaceholderText('应用 Client ID'), { target: { value: 'gmail_client_123' } })
      fireEvent.click(screen.getByRole('button', { name: '发起 OAuth PKCE 授权' }))
      await waitFor(() => {
        expect(calls.some(c => c.url === 'api/connectors/gmail/oauth/start' && c.body?.clientId === 'gmail_client_123')).toBe(true)
      })
      expect(openMock).toHaveBeenCalledWith('about:blank', '_blank', 'width=620,height=720')
      expect(order.indexOf('window.open:about:blank')).toBeLessThan(order.indexOf('fetch:api/connectors/gmail/oauth/start'))
      await waitFor(() => {
        expect(fakePopup.location.href).toBe('https://accounts.google.com/o/oauth2/v2/auth?state=pkce_1')
      })
      const authLink = await screen.findByRole('link', { name: /前往授权页/ })
      expect(authLink.getAttribute('href')).toBe('https://accounts.google.com/o/oauth2/v2/auth?state=pkce_1')

      // 4) 切到双模式 Notion：展示 OAuth 与 API Token 切换按钮；空令牌点击「保存并连接」给出红字提示
      fireEvent.click(screen.getByRole('button', { name: '取消' }))
      fireEvent.click(screen.getAllByRole('button', { name: '一键接入' })[1]!)
      expect(screen.getByRole('button', { name: /OAuth 2\.0/ })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /API Token/ }))
      fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))
      await screen.findByText('请填写访问令牌 / API Token')
    } finally {
      view.unmount()
      window.open = origOpen
    }
  })

  it('9. 发任务页与 GY 智能体上下文面板选择 OpenCode 引擎时直接列出并透传本机免费模型', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url === 'api/runners') {
        return jsonRes({
          items: [
            { id: 'pi', name: 'Pi', kind: 'agent', available: true, recommendedModels: [] },
            {
              id: 'opencode',
              name: 'OpenCode CLI',
              kind: 'agent',
              available: true,
              recommendedModels: [
                { id: 'opencode/deepseek-v4.1-flash-free', label: 'deepseek-v4.1-flash-free（OpenCode 默认 · 免费）', supportsThinking: true },
                { id: 'opencode/flint-v1.1-free', label: 'flint-v1.1-free（OpenCode 免费）', supportsThinking: true },
              ],
            },
          ],
          scripts: [],
        })
      }
      if (url === 'api/models') {
        return jsonRes({
          default: 'g1/gemini-4-neon-task',
          autoSelect: true,
          items: [{ ref: 'g1/gemini-4-neon-task', provider: 'g1', providerName: 'gemini', model: 'gemini-4-neon-task', label: 'gemini-4-neon-task', enabled: true, supportsThinking: true }],
        })
      }
      if (url === 'api/tickets' && method === 'POST') {
        return jsonRes({ ok: true, ticketId: 'tk_oc_free_1' })
      }
      if (url === 'api/director/sessions') {
        return jsonRes({
          items: [{ id: 's_oc', title: 'OpenCode 派单', channel: 'web', userId: 'console', archived: false, updatedAt: '2026-12-15T00:00:00Z' }],
          pendingActions: [],
        })
      }
      if (url.startsWith('api/director/sessions/s_oc?')) {
        return jsonRes({
          session: { id: 's_oc', title: 'OpenCode 派单', channel: 'web', userId: 'console', archived: false },
          messages: [{ id: 1, role: 'assistant', content: '你好，准备就绪', createdAt: '2026-12-15T00:00:00Z' }],
          pendingActions: [],
        })
      }
      if (url === 'api/director/chat/stream' && method === 'POST') {
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(ctl) {
            ctl.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'done', result: { ok: true, sessionId: 's_oc', reply: '已派发 OpenCode 免费模型执行' } })}\n\n`))
            ctl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.startsWith('api/browser/session?')) return jsonRes({ state: 'disabled' })
      if (url === 'api/team/bots' || url === 'api/projects' || url === 'api/secrets' || url === 'api/director/approval-grants' || url.startsWith('api/missions') || url.startsWith('api/artifacts') || url.startsWith('api/tickets')) {
        return jsonRes({ items: [] })
      }
      if (url === 'api/settings/council' || url === 'api/settings/collab') return jsonRes({ enabled: false })
      return jsonRes({ ok: true })
    }) as typeof fetch

    // 1) 发任务页 NewTask：切执行器到 OpenCode CLI 后直接可选并提交本机免费模型
    const prevHash = window.location.hash
    const askView = render(<><ToastHost /><NewTask /></>)
    try {
      await screen.findByRole('option', { name: /OpenCode CLI/ })
      fireEvent.change(screen.getByLabelText(/执行器（本机）/), { target: { value: 'opencode' } })
      await screen.findByRole('option', { name: /deepseek-v4\.1-flash-free（OpenCode 默认 · 免费）/ })
      fireEvent.change(screen.getByLabelText('执行模型'), { target: { value: 'opencode/deepseek-v4.1-flash-free' } })
      fireEvent.change(screen.getByPlaceholderText(/想让它做什么/), { target: { value: '用 OpenCode 免费模型编写脚本' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      await waitFor(() => {
        const req = calls.find(c => c.url === 'api/tickets' && c.method === 'POST')
        expect(req?.body?.runnerId).toBe('opencode')
        expect(req?.body?.model).toBe('opencode/deepseek-v4.1-flash-free')
      })
    } finally {
      askView.unmount()
      window.location.hash = prevHash
    }

    // 2) GY 智能体上下文面板：选 OpenCode CLI + 免费模型，胶囊可见且聊天请求透传给 context.runnerId / context.model
    calls.length = 0
    const dirView = render(<><ToastHost /><Director /></>)
    try {
      await screen.findByText('你好，准备就绪')
      fireEvent.click(screen.getByRole('button', { name: /上下文/ }))
      fireEvent.change(screen.getByLabelText('偏好执行引擎'), { target: { value: 'opencode' } })
      await screen.findByRole('option', { name: /flint-v1\.1-free（OpenCode 免费）/ })
      fireEvent.change(screen.getByLabelText('偏好执行模型'), { target: { value: 'opencode/deepseek-v4.1-flash-free' } })
      expect(screen.getByText('模型：opencode/deepseek-v4.1-flash-free')).toBeTruthy()

      const ta = screen.getByLabelText('给 GY 智能体的消息') as HTMLTextAreaElement
      fireEvent.change(ta, { target: { value: '帮我派发一个测试任务' } })
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
      await waitFor(() => {
        const chatReq = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST')
        expect(chatReq?.body?.context?.runnerId).toBe('opencode')
        expect(chatReq?.body?.context?.model).toBe('opencode/deepseek-v4.1-flash-free')
      })
    } finally {
      dirView.unmount()
    }
  })
})
