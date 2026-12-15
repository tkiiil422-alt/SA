// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage, buildConversationBlocks, groupConversationTurns } from '../src/workbench'
import { LiveContext } from '../src/useLive'
import { DialogHost, ToastHost } from '../src/ui'
import type { Step } from '../src/useSteps'
import { installMobileViewportLock } from '../src/hooks/useViewportLock'

describe('buildConversationBlocks (Claude Desktop × ORCA timeline)', () => {
  it('merges user steps, backfills historical prompt/inputs without duplicates, and groups ORCA traces', () => {
    const steps: Step[] = [
      { id: 1, seq: 1, at: '2026-12-08T10:00:00.000Z', kind: 'user', tool: 'initial', summary: '重构工作台界面', detail: '重构工作台界面', status: 'done', runnerId: 'claude-code' },
      { id: 2, seq: 2, at: '2026-12-08T10:00:01.000Z', kind: 'think', summary: '先检查代码', detail: '先检查 web/src/workbench.tsx', status: 'done', runnerId: 'claude-code' },
      { id: 3, seq: 3, at: '2026-12-08T10:00:02.000Z', kind: 'tool', tool: 'Read', summary: 'web/src/workbench.tsx', status: 'done', ms: 400, runnerId: 'claude-code' },
      { id: 4, seq: 4, at: '2026-12-08T10:00:03.000Z', kind: 'tool', tool: 'Edit', summary: 'web/src/workbench.tsx', status: 'done', ms: 600, runnerId: 'claude-code' },
      { id: 5, seq: 5, at: '2026-12-08T10:00:04.000Z', kind: 'say', summary: '已完成首轮重构。', detail: '已完成首轮重构。', status: 'done', runnerId: 'claude-code', model: 'claude-sonnet-4-6' },
      { id: 6, seq: 6, at: '2026-12-08T10:00:10.000Z', kind: 'user', tool: 'steer', summary: '请补充移动端样式', detail: '请补充移动端样式', status: 'done', runnerId: 'claude-code' },
      { id: 7, seq: 7, at: '2026-12-08T10:00:11.000Z', kind: 'tool', tool: 'Bash', summary: 'pnpm --dir web run build', status: 'running', runnerId: 'claude-code' },
    ]

    const blocks = buildConversationBlocks({
      steps,
      // 与 step 1 相同的 prompt 不得重复生成一个用户气泡
      prompt: { text: '重构工作台界面', at: '2026-12-08T09:59:59.000Z' },
      inputs: [
        { id: 'in_hist', kind: 'text', at: '2026-12-08T10:00:08.000Z', text: 'A person sent a new instruction on this ticket: 记得保留多引擎对比按钮' },
      ],
      optimisticMsgs: [
        // 已被 step 6 同步，应自动消除；另一条未同步的乐观追问应立即可见
        { id: 'opt_dup', ticketId: 'tk1', at: '2026-12-08T10:00:09.000Z', tag: '实时改向', text: '请补充移动端样式' },
        { id: 'opt_new', ticketId: 'tk1', at: '2026-12-08T10:00:15.000Z', tag: '排队追问', text: '顺便跑一下 vitest' },
      ],
      isRunning: true,
      streamingThought: '正在输出最终验证报告',
      streamingText: '正在运行构建脚本…',
      fallbackRunnerId: 'claude-code',
    })

    const userTexts = blocks.filter(b => b.type === 'user').map(b => b.text)
    expect(userTexts).toEqual([
      '重构工作台界面',
      '记得保留多引擎对比按钮',
      '请补充移动端样式',
      '顺便跑一下 vitest',
    ])

    const traces = blocks.filter((b): b is Extract<typeof blocks[number], { type: 'trace' }> => b.type === 'trace')
    expect(traces).toHaveLength(3)
    // 第一段已完成（主动折叠态），统计包含 读 1 · 改 1
    expect(traces[0]?.active).toBe(false)
    expect(traces[0]?.counts).toEqual(expect.arrayContaining([
      { cat: 'read', label: '读', count: 1 },
      { cat: 'edit', label: '改', count: 1 },
    ]))
    // 第二段包含进行中的 Bash 工具调用
    expect(traces[1]?.active).toBe(true)
    expect(traces[1]?.counts).toEqual(expect.arrayContaining([{ cat: 'term', label: '命令', count: 1 }]))
    // 第三段紧接用户最新排队消息，展示实时思考流
    expect(traces[2]?.active).toBe(true)
    expect(traces[2]?.liveThought).toBe('正在输出最终验证报告')

    const replies = blocks.filter((b): b is Extract<typeof blocks[number], { type: 'assistant' }> => b.type === 'assistant')
    expect(replies).toHaveLength(2)
    expect(replies[0]?.text).toBe('已完成首轮重构。')
    expect(replies[1]).toMatchObject({ text: '正在运行构建脚本…', live: true })
  })

  it('backfills historical tickets that predate kind=user activity steps', () => {
    const blocks = buildConversationBlocks({
      steps: [
        { id: 10, seq: 10, at: '2026-12-07T08:01:00.000Z', kind: 'tool', tool: 'bash', summary: 'ls -la', status: 'done', ms: 120 },
        { id: 11, seq: 11, at: '2026-12-07T08:01:05.000Z', kind: 'say', summary: '目录查看完成', detail: '目录查看完成', status: 'done' },
      ],
      prompt: { text: '检查旧工单工作区目录', at: '2026-12-07T08:00:50.000Z' },
      inputs: [],
      isRunning: false,
    })

    expect(blocks.map(b => b.type)).toEqual(['user', 'trace', 'assistant'])
    expect(blocks[0]).toMatchObject({ type: 'user', tag: '初始任务', text: '检查旧工单工作区目录' })
  })

  it('unwraps and deduplicates reopened ticket instructions across inputs and user steps', () => {
    const wrapped = 'This ticket ended earlier (completed). A person reopened it with a new instruction; continue in the same workspace and report ready when it is done.\n\nInstruction: 看下实盘模块'
    const blocks = buildConversationBlocks({
      steps: [
        { id: 1, seq: 1, at: '2026-12-08T14:30:00.000Z', kind: 'user', tool: 'initial', summary: '初始化工作区', detail: '初始化工作区', status: 'done' },
        { id: 2, seq: 2, at: '2026-12-08T14:30:05.000Z', kind: 'say', summary: '已完成', detail: '已完成', status: 'done' },
        { id: 3, seq: 3, at: '2026-12-08T14:39:07.000Z', kind: 'user', tool: 'follow_up', summary: wrapped, detail: wrapped, status: 'done' },
      ],
      prompt: { text: '初始化工作区', at: '2026-12-08T14:30:00.000Z' },
      inputs: [
        { id: 'in_reopen', kind: 'text', at: '2026-12-08T14:39:07.000Z', text: wrapped },
      ],
      isRunning: false,
    })

    const userBlocks = blocks.filter((b): b is Extract<typeof blocks[number], { type: 'user' }> => b.type === 'user')
    expect(userBlocks).toHaveLength(2)
    expect(userBlocks[1]?.text).toBe('看下实盘模块')
    expect(userBlocks[1]?.tag).toBe('继续执行')
    expect(userBlocks.some(b => b.text.includes('This ticket ended earlier'))).toBe(false)
  })
})

describe('WorkbenchPage 交互升级：模型选择、思考等级、自定义目录、偏好持久化与 Compare/Handoff', () => {
  const origFetch = globalThis.fetch
  let requests: Array<{ url: string; method: string; body?: any }> = []
  let fleetItems: any[] = []

  beforeEach(() => {
    localStorage.clear()
    location.hash = '#/workbench'
    requests = []
    fleetItems = []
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
    Element.prototype.scrollIntoView = vi.fn()

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url, method, body: parsedBody })

      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/workbench/fleet')) {
        return jsonRes({
          now: '2026-12-08T12:00:00.000Z',
          slots: { used: 0, max: 4, reservedForPerson: 1 },
          runners: [
            {
              id: 'claude-code',
              name: 'Claude Code CLI',
              kind: 'agent',
              available: true,
              supportsThinking: true,
              thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
              supportsCustomDir: true,
              recommendedModels: [
                { id: 'sonnet', label: 'Sonnet（默认均衡）', alias: 'sonnet', supportsThinking: true },
                { id: 'opus', label: 'Opus（深度推理）', alias: 'opus', supportsThinking: true },
              ],
            },
            {
              id: 'codex',
              name: 'Codex CLI',
              kind: 'agent',
              available: true,
              supportsThinking: true,
              thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
              supportsCustomDir: true,
              recommendedModels: [{ id: 'gpt-5.4', label: 'GPT-5.4', supportsThinking: true }],
            },
            {
              id: 'opencode',
              name: 'OpenCode CLI',
              kind: 'agent',
              available: false,
              detail: '未安装 opencode',
              supportsThinking: true,
              thinkingLevels: ['off', 'low', 'medium', 'high'],
              supportsCustomDir: true,
            },
            {
              id: 'pi',
              name: 'Pi（宿主机）',
              kind: 'agent',
              available: true,
              supportsThinking: true,
              thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
              supportsCustomDir: true,
            },
          ],
          items: fleetItems,
        })
      }
      if (url.startsWith('api/models')) {
        return jsonRes({
          default: 'p1/claude-sonnet',
          items: [
            { ref: 'p1/claude-sonnet', provider: 'p1', providerName: 'Anthropic', model: 'claude-sonnet', label: 'Claude Sonnet', enabled: true, supportsThinking: true },
            { ref: 'p1/gpt-5.4', provider: 'p1', providerName: 'OpenAI', model: 'gpt-5.4', label: 'GPT-5.4', enabled: true, supportsThinking: true },
          ],
        })
      }
      if (url.startsWith('api/runners')) {
        return jsonRes({ items: [], scripts: [] })
      }
      if (url.startsWith('api/projects')) {
        return jsonRes({ items: [{ id: 'p_demo', name: '演示项目', status: 'ready' }] })
      }
      if (url.startsWith('api/system/dirs')) {
        return jsonRes({
          current: '/home/dev/workspace',
          parent: '/home/dev',
          home: '/home/dev',
          workspaceRoot: '/home/dev/superagent-workspaces',
          items: [{ name: 'my-app', path: '/home/dev/workspace/my-app', hasGit: true }],
          presets: [{ label: '主目录', path: '/home/dev' }],
        })
      }
      if (url === 'api/tickets' && method === 'POST') {
        const newItem = {
          ticketId: 'tk_wb_1',
          title: '工作台测试任务',
          status: 'open',
          stage: 'working',
          needsPerson: false,
          runnerId: parsedBody.runnerId || 'pi',
          model: parsedBody.model || 'sonnet',
          thinkingLevel: parsedBody.thinkingLevel || 'high',
          cwd: parsedBody.customDir || '/home/dev/workspace/my-app',
          createdAt: '2026-12-08T12:00:00.000Z',
          updatedAt: '2026-12-08T12:00:00.000Z',
          costUsd: 0,
        }
        fleetItems = [newItem]
        return jsonRes({ ok: true, ticketId: 'tk_wb_1' })
      }
      if (url.startsWith('api/tickets/tk_wb_1/activity')) {
        return jsonRes({ items: [], last: 0 })
      }
      if (url.startsWith('api/tickets/tk_wb_1/terminal')) {
        return jsonRes({ ticketId: 'tk_wb_1', text: '' })
      }
      if (url.startsWith('api/tickets/tk_wb_1/session')) {
        return jsonRes({ exists: false, messages: [] })
      }
      if (url.startsWith('api/tickets/tk_wb_1')) {
        return jsonRes({
          id: 'tk_wb_1',
          title: '工作台测试任务',
          status: 'open',
          runnerId: fleetItems[0]?.runnerId || 'claude-code',
          thinkingLevel: fleetItems[0]?.thinkingLevel || 'high',
          cwd: fleetItems[0]?.cwd || '/home/dev/workspace/my-app',
          model: { ref: fleetItems[0]?.model || 'sonnet' },
          prompt: { text: '初始需求', at: '2026-12-08T12:00:00.000Z' },
          inputs: [],
          deliverables: [],
          previews: [],
        })
      }
      if (url === 'api/workbench/tickets/tk_wb_1/steer' && method === 'POST') {
        return jsonRes({ ok: true, engine: 'claude-code', mode: 'steer', steered: true })
      }
      if (url === 'api/workbench/tickets/tk_wb_1/handoff' && method === 'POST') {
        return jsonRes({ ok: true, fromRunnerId: 'claude-code', toRunnerId: parsedBody.toRunnerId, forked: false, started: true })
      }
      if (url === 'api/workbench/compare' && method === 'POST') {
        return jsonRes({ ok: true, groupId: 'cmp_1', tickets: [{ ticketId: 'tk_cmp_1', runnerId: 'claude-code' }] })
      }
      return jsonRes({})
    }) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('新对话画布透传模型/思考等级/浏览目录，并持久化偏好到 localStorage', async () => {
    const view = render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, {}), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 1. 选择模型 sonnet 与思考等级 high
    const modelSelect = await screen.findByLabelText('选择模型')
    await waitFor(() => expect(modelSelect.querySelector('option[value="sonnet"]')).toBeTruthy())
    fireEvent.change(modelSelect, { target: { value: 'sonnet' } })

    fireEvent.click(await screen.findByRole('button', { name: '高' }))

    // 2. 切换「宿主机自定义目录」并通过目录浏览器选中子目录
    fireEvent.click(screen.getByRole('tab', { name: '宿主机自定义目录' }))
    fireEvent.click(screen.getByRole('button', { name: '浏览目录' }))
    const subBtn = await screen.findByText(/my-app/)
    fireEvent.click(subBtn.closest('.wb-diritem')!.querySelector('button.btn')!)
    await waitFor(() => expect((screen.getByLabelText('宿主机自定义目录') as HTMLInputElement).value).toContain('my-app'))

    const dirInput = screen.getByLabelText('宿主机自定义目录') as HTMLInputElement
    expect(dirInput.value).toContain('my-app')

    // 3. 验证偏好持久化至 localStorage
    const saved = JSON.parse(localStorage.getItem('sa_wb_prefs_v1') || '{}')
    expect(saved.thinkingLevel).toBe('high')
    expect(saved.wsMode).toBe('custom')
    expect(saved.customDir).toContain('my-app')
    expect(saved.modelByRunner['claude-code']).toBe('sonnet')

    // 4. 发送新任务，验证 POST /api/tickets 透传 model/thinkingLevel/customDir/runnerId
    const promptBox = screen.getByPlaceholderText(/发送任务，或粘贴\/拖入日志/)
    fireEvent.change(promptBox, { target: { value: '请完成模块升级并跑通测试' } })
    fireEvent.click(screen.getByRole('button', { name: '发送任务' }))

    await waitFor(() => {
      const postTicket = requests.find(r => r.url === 'api/tickets' && r.method === 'POST')
      expect(postTicket).toBeDefined()
      expect(postTicket!.body).toMatchObject({
        text: '请完成模块升级并跑通测试',
        runnerId: 'claude-code',
        model: 'sonnet',
        thinkingLevel: 'high',
      })
      expect(postTicket!.body.customDir).toContain('my-app')
    })

    // 5. 不可用执行器（OpenCode）显示引导前往 #/tools 的链接
    view.unmount()
    const view2 = render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(WorkbenchPage, {}),
      ),
    )
    // 验证偏好已从 localStorage 回显
    fireEvent.click(await screen.findByRole('button', { name: /新对话/ }))
    const dirInputAfterReload = await screen.findByLabelText('宿主机自定义目录') as HTMLInputElement
    expect(dirInputAfterReload.value).toContain('my-app')

    fireEvent.click(screen.getByRole('button', { name: /OpenCode/ }))
    const toolsLink = await screen.findByRole('link', { name: /前往 AI 工具版本中心/ })
    expect(toolsLink.getAttribute('href')).toBe('#/tools')
    view2.unmount()
  })

  it('活跃会话支持运行中切换模型/思考等级发送 steer，以及 Compare / Handoff 参数传递', async () => {
    fleetItems = [{
      ticketId: 'tk_wb_1',
      title: '工作台测试任务',
      status: 'open',
      stage: 'working',
      needsPerson: false,
      runnerId: 'claude-code',
      model: 'sonnet',
      thinkingLevel: 'medium',
      cwd: '/home/dev/workspace/my-app',
      createdAt: '2026-12-08T12:00:00.000Z',
      updatedAt: '2026-12-08T12:00:00.000Z',
      costUsd: 0.01,
    }]

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_wb_1' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 1. 运行中切换会话模型与思考等级并发送 steer
    const sessionModelSel = await screen.findByLabelText('切换当前会话模型')
    fireEvent.change(sessionModelSel, { target: { value: 'opus' } })
    const sessionThinkSel = screen.getAllByLabelText('思考等级')[0]!
    fireEvent.change(sessionThinkSel, { target: { value: 'max' } })

    const steerInput = screen.getByPlaceholderText(/输入实时改向指令/)
    fireEvent.change(steerInput, { target: { value: '切换为 opus 极限思考继续' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await waitFor(() => {
      const steerReq = requests.find(r => r.url === 'api/workbench/tickets/tk_wb_1/steer' && r.method === 'POST')
      expect(steerReq).toBeDefined()
      expect(steerReq!.body).toMatchObject({
        text: '切换为 opus 极限思考继续',
        model: 'opus',
        thinkingLevel: 'max',
      })
    })

    // 2. 打开 HandoffModal，验证传参至 /handoff
    fireEvent.click(screen.getByRole('button', { name: '换引擎' }))
    await screen.findByText(/热切换执行引擎交接/)
    const handoffBtn = screen.getByRole('button', { name: '确认交接' })
    fireEvent.click(handoffBtn)
    await waitFor(() => {
      const hoReq = requests.find(r => r.url === 'api/workbench/tickets/tk_wb_1/handoff' && r.method === 'POST')
      expect(hoReq).toBeDefined()
      expect(hoReq!.body.toRunnerId).toBe('codex')
    })

    // 3. 打开 CompareModal，混选 Claude Code + Pi 分引擎设置模型并选择宿主机目录提交 /compare
    fireEvent.click(screen.getByRole('button', { name: '多引擎对比' }))
    await screen.findByText(/多引擎同题并行对比/)

    // 取消勾选 codex，勾选 pi，验证分引擎模型选择与混选提示
    const checks = document.querySelectorAll('.wb-checks input[type="checkbox"]') as NodeListOf<HTMLInputElement>
    // checks: 0=claude-code, 1=codex, 2=opencode, 3=pi
    fireEvent.click(checks[1]!) // 取消 codex
    fireEvent.click(checks[3]!) // 勾选 pi
    expect(await screen.findByText(/Pi 使用已配置网关模型/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Claude Code 模型'), { target: { value: 'sonnet' } })
    fireEvent.change(screen.getByLabelText('Pi（宿主机） 模型'), { target: { value: 'p1/claude-sonnet' } })

    fireEvent.click(screen.getByRole('tab', { name: '宿主机目录' }))
    fireEvent.change(screen.getByPlaceholderText('/home/user/my-project'), { target: { value: '/home/dev/repo' } })
    fireEvent.change(screen.getByPlaceholderText(/输入想让多个引擎同题执行的任务描述/), { target: { value: '同题对比优化' } })
    fireEvent.click(screen.getByRole('button', { name: /并行启动对比/ }))

    await waitFor(() => {
      const cmpReq = requests.find(r => r.url === 'api/workbench/compare' && r.method === 'POST')
      expect(cmpReq).toBeDefined()
      expect(cmpReq!.body).toMatchObject({
        prompt: '同题对比优化',
        runners: ['claude-code', 'pi'],
        models: { 'claude-code': 'sonnet', pi: 'p1/claude-sonnet' },
        customDir: '/home/dev/repo',
      })
    })

    // 4. 打开右侧检查器，确认仅保留 终端 / Diff / 预览（不再存在重复的「产物」tab）
    fireEvent.click(screen.getByRole('button', { name: '检查器' }))
    expect(screen.getByRole('tab', { name: '终端' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Diff' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '预览' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '产物' })).toBeNull()
  })

  it('工作台输入聚焦不抢历史阅读位置，已贴底时随键盘或输入区高度变化继续跟随', async () => {
    const originalMedia = window.matchMedia
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('matchMedia', (q: string) => ({ ...originalMedia(q), matches: q.includes('max-width: 959px') }))
    let resizeFeed: (() => void) | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: () => void) {}
      observe(target: Element) {
        if (target.classList.contains('wb-feed')) resizeFeed = this.notify
      }
      disconnect() {}
    })
    const dispose = installMobileViewportLock()
    try {
      render(React.createElement(WorkbenchPage, { ticketId: 'tk_wb_1' }))
      await screen.findByText('初始需求')
      await new Promise(resolve => requestAnimationFrame(resolve))
      const feed = document.querySelector('.wb-feed') as HTMLElement
      Object.defineProperty(feed, 'scrollHeight', { configurable: true, value: 1200 })
      Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 400 })
      // 离底 205px：不在工作台跟随区，却落在旧键盘逻辑强制贴底的 260px 范围内。
      fireEvent.scroll(feed, { target: { scrollTop: 595 } })
      const jump = screen.getByRole('button', { name: /回到底部/ })
      vi.useFakeTimers()
      const input = document.querySelector('.wb-composebox textarea') as HTMLTextAreaElement
      input.focus()
      vi.advanceTimersByTime(400)
      expect(feed.scrollTop).toBe(595)
      expect(resizeFeed).toBeDefined()
      Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 200 })
      resizeFeed!()
      expect(feed.scrollTop).toBe(595)
      fireEvent.click(jump)
      // jsdom 不会像浏览器一样自动把 scrollTop 限制在最大值。
      feed.scrollTop = 1000
      Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 120 })
      resizeFeed!()
      expect(feed.scrollTop).toBe(1200)
    } finally {
      dispose()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('手机端渲染精简状态条与 4 视图（无产物页），并可通过配置抽屉切换模型与思考等级', async () => {
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('max-width: 959px'),
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    fleetItems = [{
      ticketId: 'tk_wb_1',
      title: '手机端排版优化任务',
      status: 'ended',
      stage: 'completed',
      outcome: 'completed',
      needsPerson: false,
      runnerId: 'claude-code',
      model: 'sonnet',
      thinkingLevel: 'high',
      cwd: '/home/dev/workspace/my-app',
      createdAt: '2026-12-08T12:00:00.000Z',
      updatedAt: '2026-12-08T12:00:00.000Z',
      costUsd: 0.42,
    }]

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_wb_1' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 移动顶栏仅有 4 个 tab，无「产物」tab
    expect(await screen.findByRole('tab', { name: '对话流' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '终端' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Diff' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '预览' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '产物' })).toBeNull()

    // 底部摘要胶囊与顶部单行状态条存在，且主视图不平铺重复下拉框
    expect(document.querySelector('.wb-mhud')).toBeTruthy()
    const cfgPill = document.querySelector('.wb-cfgpill') as HTMLButtonElement
    expect(cfgPill).toBeTruthy()
    expect(screen.queryByLabelText('切换当前会话模型')).toBeNull()

    // 点击配置胶囊弹出「会话配置与详情」Sheet，在其中切换模型和思考等级
    fireEvent.click(cfgPill)
    expect(await screen.findByText('会话配置与详情')).toBeTruthy()
    const sheetModelSel = await screen.findByLabelText('切换当前会话模型')
    fireEvent.change(sheetModelSel, { target: { value: 'opus' } })
    fireEvent.click(screen.getByRole('button', { name: '极限' }))
    fireEvent.click(document.querySelector('.sheet__close') as HTMLButtonElement)

    const input = screen.getByPlaceholderText(/给 Claude Code 发下一条消息/)
    fireEvent.change(input, { target: { value: '用极限思考复查手机排版' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await waitFor(() => {
      const steerReq = requests.find(r => r.url === 'api/workbench/tickets/tk_wb_1/steer' && r.method === 'POST')
      expect(steerReq).toBeDefined()
      expect(steerReq!.body).toMatchObject({
        text: '用极限思考复查手机排版',
        model: 'opus',
        thinkingLevel: 'max',
      })
    })
  })

  it('从旧会话点击新对话发起新任务时：不因 fleetPoll 延迟而弹回旧会话，也不被旧会话在途响应污染', async () => {
    const baseFetch = globalThis.fetch
    let holdNewFleet = true
    let resolveDelayedOldActivity: ((resp: Response) => void) | undefined

    fleetItems = [{
      ticketId: 'tk_old',
      title: '旧历史会话',
      status: 'ended',
      stage: 'completed',
      outcome: 'completed',
      needsPerson: false,
      runnerId: 'claude-code',
      model: 'sonnet',
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:05:00.000Z',
      costUsd: 0.12,
    }]

    let oldActivityFetchCount = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/tickets/tk_old/activity')) {
        oldActivityFetchCount += 1
        requests.push({ url, method, body: parsedBody })
        if (oldActivityFetchCount === 1) {
          return jsonRes({
            items: [
              { id: 1, seq: 1, at: '2026-12-08T10:00:00.000Z', kind: 'user', tool: 'initial', summary: '旧会话第一条提问', detail: '旧会话第一条提问', status: 'done' },
              { id: 2, seq: 2, at: '2026-12-08T10:00:05.000Z', kind: 'say', summary: '旧会话历史回复正文', detail: '旧会话历史回复正文', status: 'done' },
            ],
            last: 2,
          })
        }
        return await new Promise<Response>(resolve => {
          resolveDelayedOldActivity = resolve
        })
      }
      if (url.startsWith('api/tickets/tk_old/terminal')) {
        requests.push({ url, method })
        return jsonRes({ ticketId: 'tk_old', text: '旧终端输出' })
      }
      if (url.startsWith('api/tickets/tk_old')) {
        requests.push({ url, method })
        return jsonRes({
          id: 'tk_old',
          title: '旧历史会话',
          status: 'ended',
          runnerId: 'claude-code',
          prompt: { text: '旧会话第一条提问', at: '2026-12-08T10:00:00.000Z' },
          inputs: [],
          deliverables: [],
          previews: [],
        })
      }
      if (url === 'api/tickets' && method === 'POST') {
        requests.push({ url, method, body: parsedBody })
        // 故意保持 holdNewFleet=true 模拟 fleetPoll 尚未包含 tk_new 的窗口期
        return jsonRes({ ok: true, ticketId: 'tk_new' })
      }
      if (url.startsWith('api/workbench/fleet') && holdNewFleet) {
        return await baseFetch(input, init)
      }
      if (url.startsWith('api/tickets/tk_new/activity')) {
        requests.push({ url, method })
        return jsonRes({
          items: [
            { id: 10, seq: 10, at: '2026-12-08T19:00:00.000Z', kind: 'user', tool: 'initial', summary: '全新独立对话需求', detail: '全新独立对话需求', status: 'done' },
          ],
          last: 10,
        })
      }
      if (url.startsWith('api/tickets/tk_new/terminal')) {
        requests.push({ url, method })
        return jsonRes({ ticketId: 'tk_new', text: '' })
      }
      if (url.startsWith('api/tickets/tk_new')) {
        requests.push({ url, method })
        return jsonRes({
          id: 'tk_new',
          title: '全新独立对话',
          status: 'open',
          runnerId: 'claude-code',
          prompt: { text: '全新独立对话需求', at: '2026-12-08T19:00:00.000Z' },
          inputs: [],
          deliverables: [],
          previews: [],
        })
      }
      return await baseFetch(input, init)
    }) as typeof fetch

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_old' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 先确认旧对话已展示
    expect(await screen.findByText('旧会话历史回复正文')).toBeTruthy()

    // 点击「新对话」进入新开画布，旧对话内容立即消失
    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(screen.queryByText('旧会话历史回复正文')).toBeNull()
    expect(screen.queryByText('旧会话第一条提问')).toBeNull()

    // 发送新任务（POST 返回 tk_new，此时 fleetItems 里还没有 tk_new）
    const promptBox = await screen.findByPlaceholderText(/发送任务，或粘贴\/拖入日志/)
    fireEvent.change(promptBox, { target: { value: '全新独立对话需求' } })
    fireEvent.click(screen.getByRole('button', { name: '发送任务' }))

    // 若之前还卡在 tk_old / 弹回 tk_old，这里就会出现旧会话回复或请求错误路径
    expect(await screen.findByText('全新独立对话需求')).toBeTruthy()
    expect(screen.queryByText('旧会话历史回复正文')).toBeNull()
    expect(screen.queryByText('旧会话第一条提问')).toBeNull()

    // 即使旧会话延迟的 activity 在切换到 tk_new 之后才返回，也绝不能污染 tk_new
    if (resolveDelayedOldActivity) {
      resolveDelayedOldActivity(new Response(JSON.stringify({
        items: [{ id: 99, seq: 99, at: '2026-12-08T10:00:09.000Z', kind: 'say', summary: '延迟串入的旧回复', detail: '延迟串入的旧回复', status: 'done' }],
        last: 99,
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    await new Promise(r => setTimeout(r, 30))
    expect(screen.queryByText('延迟串入的旧回复')).toBeNull()
    expect(screen.queryByText('旧会话历史回复正文')).toBeNull()
    expect(requests.some(r => r.url.startsWith('api/tickets/tk_new'))).toBe(true)
    holdNewFleet = false
  })

  it('快速切换会话时丢弃上一工单未中止或延迟返回的 activity，避免旧消息串入目标工单', async () => {
    const baseFetch = globalThis.fetch
    let resolveSlowA: ((resp: Response) => void) | undefined

    fleetItems = [
      {
        ticketId: 'tk_a',
        title: '工单 A',
        status: 'ended',
        stage: 'completed',
        outcome: 'completed',
        needsPerson: false,
        runnerId: 'claude-code',
        createdAt: '2026-12-08T10:00:00.000Z',
        updatedAt: '2026-12-08T10:05:00.000Z',
        costUsd: 0,
      },
      {
        ticketId: 'tk_b',
        title: '工单 B',
        status: 'ended',
        stage: 'completed',
        outcome: 'completed',
        needsPerson: false,
        runnerId: 'codex',
        createdAt: '2026-12-08T11:00:00.000Z',
        updatedAt: '2026-12-08T11:05:00.000Z',
        costUsd: 0,
      },
    ]

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })
      if (url.startsWith('api/tickets/tk_a/activity')) {
        return await new Promise<Response>(resolve => {
          resolveSlowA = resolve
        })
      }
      if (url.startsWith('api/tickets/tk_b/activity')) {
        return jsonRes({
          items: [{ id: 21, seq: 21, at: '2026-12-08T11:00:01.000Z', kind: 'say', summary: '仅属于工单 B 的回复', detail: '仅属于工单 B 的回复', status: 'done' }],
          last: 21,
        })
      }
      if (url.startsWith('api/tickets/tk_a')) {
        return jsonRes({ id: 'tk_a', title: '工单 A', status: 'ended', runnerId: 'claude-code', deliverables: [], previews: [] })
      }
      if (url.startsWith('api/tickets/tk_b')) {
        return jsonRes({ id: 'tk_b', title: '工单 B', status: 'ended', runnerId: 'codex', deliverables: [], previews: [] })
      }
      return await baseFetch(input, init)
    }) as typeof fetch

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(WorkbenchPage, { ticketId: 'tk_a' }),
      ),
    )

    // 在 tk_a 请求尚在途时，点击侧边栏切换到 tk_b
    const cardB = await screen.findByText('工单 B')
    fireEvent.click(cardB)
    expect(await screen.findByText('仅属于工单 B 的回复')).toBeTruthy()

    // 迟到的 tk_a 响应此时才返回，应被直接忽略
    if (resolveSlowA) {
      resolveSlowA(new Response(JSON.stringify({
        items: [{ id: 11, seq: 11, at: '2026-12-08T10:00:01.000Z', kind: 'say', summary: '不该混入的工单 A 回复', detail: '不该混入的工单 A 回复', status: 'done' }],
        last: 11,
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    await new Promise(r => setTimeout(r, 30))
    expect(screen.queryByText('不该混入的工单 A 回复')).toBeNull()
    expect(screen.getByText('仅属于工单 B 的回复')).toBeTruthy()
  })

  it('长对话默认只拉最近 60 条并折叠更早轮次，点击历史轮次才挂载渲染，且支持点击「加载更早对话」按 before 游标分页', async () => {
    // 1. 纯函数校验 groupConversationTurns
    const sampleBlocks = buildConversationBlocks({
      steps: [
        { id: 1, seq: 1, at: '2026-12-09T10:00:00.000Z', kind: 'user', tool: 'initial', summary: '第1轮提问', detail: '第1轮提问', status: 'done' },
        { id: 2, seq: 2, at: '2026-12-09T10:00:05.000Z', kind: 'say', summary: '第1轮回复正文', detail: '第1轮回复正文', status: 'done' },
        { id: 3, seq: 3, at: '2026-12-09T10:01:00.000Z', kind: 'user', tool: 'reply', summary: '第2轮提问', detail: '第2轮提问', status: 'done' },
        { id: 4, seq: 4, at: '2026-12-09T10:01:05.000Z', kind: 'say', summary: '第2轮回复正文', detail: '第2轮回复正文', status: 'done' },
        { id: 5, seq: 5, at: '2026-12-09T10:02:00.000Z', kind: 'user', tool: 'reply', summary: '第3轮提问', detail: '第3轮提问', status: 'done' },
        { id: 6, seq: 6, at: '2026-12-09T10:02:05.000Z', kind: 'say', summary: '第3轮回复正文', detail: '第3轮回复正文', status: 'done' },
        { id: 7, seq: 7, at: '2026-12-09T10:03:00.000Z', kind: 'user', tool: 'reply', summary: '第4轮提问', detail: '第4轮提问', status: 'done' },
        { id: 8, seq: 8, at: '2026-12-09T10:03:05.000Z', kind: 'say', summary: '第4轮回复正文', detail: '第4轮回复正文', status: 'done' },
      ],
      isRunning: false,
    })
    const turns = groupConversationTurns(sampleBlocks)
    expect(turns).toHaveLength(4)
    expect(turns[0]?.userPreview).toBe('第1轮提问')
    expect(turns[3]?.assistantPreview).toBe('第4轮回复正文')

    // 2. 组件级校验：默认仅展开最近 2 轮，前 2 轮折叠不渲染 Markdown 正文，点击才展开；点击「加载更早对话」请求 before=101
    const baseFetch = globalThis.fetch
    const actUrls: string[] = []
    fleetItems = [{
      ticketId: 'tk_long',
      title: '超长对话工单',
      status: 'ended',
      stage: 'completed',
      outcome: 'completed',
      needsPerson: false,
      runnerId: 'claude-code',
      createdAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:05:00.000Z',
      costUsd: 0.2,
    }]

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const jsonRes = (data: unknown) => new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
      if (url.startsWith('api/tickets/tk_long/activity')) {
        actUrls.push(url)
        if (url.includes('before=101')) {
          return jsonRes({
            items: [
              { id: 51, seq: 51, at: '2026-12-09T09:50:00.000Z', kind: 'user', tool: 'initial', summary: '更早的第0轮需求', detail: '更早的第0轮需求', status: 'done' },
              { id: 52, seq: 52, at: '2026-12-09T09:50:05.000Z', kind: 'say', summary: '更早的第0轮完整回复', detail: '更早的第0轮完整回复', status: 'done' },
            ],
            last: 108,
            oldestSeq: 51,
            hasMore: false,
          })
        }
        return jsonRes({
          items: [
            { id: 101, seq: 101, at: '2026-12-09T10:00:00.000Z', kind: 'user', tool: 'reply', summary: '第1轮提问', detail: '第1轮提问', status: 'done' },
            { id: 102, seq: 102, at: '2026-12-09T10:00:05.000Z', kind: 'say', summary: '第1轮完整秘密正文_UNMOUNTED_UNTIL_CLICK', detail: '第1轮完整秘密正文_UNMOUNTED_UNTIL_CLICK', status: 'done' },
            { id: 103, seq: 103, at: '2026-12-09T10:01:00.000Z', kind: 'user', tool: 'reply', summary: '第2轮提问', detail: '第2轮提问', status: 'done' },
            { id: 104, seq: 104, at: '2026-12-09T10:01:05.000Z', kind: 'say', summary: '第2轮回复正文', detail: '第2轮回复正文', status: 'done' },
            { id: 105, seq: 105, at: '2026-12-09T10:02:00.000Z', kind: 'user', tool: 'reply', summary: '第3轮提问', detail: '第3轮提问', status: 'done' },
            { id: 106, seq: 106, at: '2026-12-09T10:02:05.000Z', kind: 'say', summary: '第3轮最近回复', detail: '第3轮最近回复', status: 'done' },
            { id: 107, seq: 107, at: '2026-12-09T10:03:00.000Z', kind: 'user', tool: 'reply', summary: '第4轮提问', detail: '第4轮提问', status: 'done' },
            { id: 108, seq: 108, at: '2026-12-09T10:03:05.000Z', kind: 'say', summary: '第4轮最新回复', detail: '第4轮最新回复', status: 'done' },
          ],
          last: 108,
          oldestSeq: 101,
          hasMore: true,
        })
      }
      if (url.startsWith('api/tickets/tk_long')) {
        return jsonRes({ id: 'tk_long', title: '超长对话工单', status: 'ended', runnerId: 'claude-code', deliverables: [], previews: [] })
      }
      return await baseFetch(input, init)
    }) as typeof fetch

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(WorkbenchPage, { ticketId: 'tk_long' }),
      ),
    )

    // 最近 2 轮默认展开可见，且首屏按 limit=60 拉取
    expect(await screen.findByText('第4轮最新回复')).toBeTruthy()
    expect(screen.getByText('第3轮最近回复')).toBeTruthy()
    expect(actUrls.some(u => u.includes('limit=60'))).toBe(true)

    // 第 1 轮默认处于折叠态，按钮 aria-expanded="false"，且其 Markdown 正文尚未挂载进 .wb-assistant
    const turn1Btn = screen.getByRole('button', { name: /第1轮提问/ })
    expect(turn1Btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelectorAll('.wb-assistant')).toHaveLength(2)

    // 点开第 1 轮后才挂载其 Markdown 完整正文
    fireEvent.click(turn1Btn)
    await waitFor(() => {
      expect(document.querySelectorAll('.wb-assistant')).toHaveLength(3)
    })

    // 点击「↑ 加载更早对话」按 before=101 向前加载历史轮次
    const loadMoreBtn = screen.getByRole('button', { name: /加载更早对话/ })
    fireEvent.click(loadMoreBtn)
    await waitFor(() => {
      expect(actUrls.some(u => u.includes('before=101'))).toBe(true)
      expect(screen.getByRole('button', { name: /更早的第0轮需求/ })).toBeTruthy()
    })
  })

  it('新对话支持直接上传真实图片/二进制文件并物化至工作区，且宿主机目录选择器支持原地新建目录并选用', async () => {
    const baseFetch = globalThis.fetch
    const uploadedCalls: string[] = []
    let createdDirBody: Record<string, any> | null = null
    let ticketPostBody: Record<string, any> | null = null

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const jsonRes = (data: unknown) => new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
      if (url.startsWith('api/workbench/attachments') && method === 'POST') {
        uploadedCalls.push(url)
        return jsonRes({
          ok: true,
          staged: true,
          stageId: 'wbatt_0123456789abcdef',
          name: 'image.png',
          savedName: 'image.png',
          mimeType: 'image/png',
          size: 35328,
          isImage: true,
          hostPath: '/home/dev/state/workbench-staging/wbatt_0123456789abcdef/image.png',
          workspaceRelPath: 'uploads/image.png',
          containerPath: '/workspace/uploads/image.png',
          previewUrl: 'api/workbench/attachments/staged/wbatt_0123456789abcdef/image.png',
        })
      }
      if (url === 'api/system/dirs' && method === 'POST') {
        createdDirBody = JSON.parse(String(init?.body || '{}'))
        return jsonRes({
          ok: true,
          dir: { name: 'brand-new-dir', path: '/home/dev/workspace/brand-new-dir', hasGit: false, canSelect: true },
        })
      }
      if (url === 'api/tickets' && method === 'POST') {
        ticketPostBody = JSON.parse(String(init?.body || '{}'))
        return jsonRes({ ok: true, ticketId: 'tk_with_img' })
      }
      return await baseFetch(input, init)
    }) as typeof fetch

    const view = render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, {}), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 1. 切换宿主机自定义目录 -> 浏览目录 -> 点击「+ 新建目录」并「创建并选用」
    fireEvent.click(await screen.findByRole('tab', { name: '宿主机自定义目录' }))
    fireEvent.click(screen.getByRole('button', { name: '浏览目录' }))
    await screen.findByText('浏览宿主机目录')
    fireEvent.click(screen.getByRole('button', { name: '+ 新建目录' }))
    const dirNameInput = await screen.findByLabelText('新目录名称')
    fireEvent.change(dirNameInput, { target: { value: 'brand-new-dir' } })
    fireEvent.click(screen.getByRole('button', { name: '创建并选用' }))

    await waitFor(() => {
      expect(createdDirBody).toEqual({ parent: '/home/dev/workspace', name: 'brand-new-dir' })
      const customDirInput = screen.getByLabelText('宿主机自定义目录') as HTMLInputElement
      expect(customDirInput.value).toBe('/home/dev/workspace/brand-new-dir')
    })

    // 2. 上传 PNG 截图 -> 走真实 POST api/workbench/attachments -> 展示缩略图 -> 发送时透传 attachmentStageIds 且不再出现旧版拒绝提示
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput.hasAttribute('accept')).toBe(false)
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [pngFile] } })

    await waitFor(() => {
      expect(uploadedCalls.some(u => u.includes('api/workbench/attachments') && u.includes('name=image.png'))).toBe(true)
      expect(document.querySelector('img.dir-att__thumb')).not.toBeNull()
    })

    const promptBox = screen.getByPlaceholderText(/发送任务/)
    fireEvent.change(promptBox, { target: { value: '请分析这张截图' } })
    fireEvent.click(screen.getByRole('button', { name: '发送任务' }))

    await waitFor(() => {
      expect(ticketPostBody).not.toBeNull()
      expect(ticketPostBody!.attachmentStageIds).toEqual(['wbatt_0123456789abcdef'])
      expect(ticketPostBody!.text).toContain('uploads/image.png')
      expect(ticketPostBody!.text).not.toContain('当前工单文本通道暂不直传二进制图片')
      expect(ticketPostBody!.customDir).toBe('/home/dev/workspace/brand-new-dir')
    })

    view.unmount()
  })

  it('工作台对话加载默认直达最底部，终端日志按 tailBytes 分段拉取最新段并支持 before 向上翻页', async () => {
    const baseFetch = globalThis.fetch
    const termUrls: string[] = []
    fleetItems = [{
      ticketId: 'tk_term_seg',
      title: '终端分段与贴底测试工单',
      status: 'ended',
      stage: 'completed',
      outcome: 'completed',
      needsPerson: false,
      runnerId: 'claude-code',
      createdAt: '2026-12-12T08:00:00.000Z',
      updatedAt: '2026-12-12T08:05:00.000Z',
      costUsd: 0.05,
    }]

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const jsonRes = (data: unknown) => new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
      if (url.startsWith('api/tickets/tk_term_seg/activity')) {
        return jsonRes({
          items: [
            { id: 1, seq: 1, at: '2026-12-12T08:00:00.000Z', kind: 'user', tool: 'initial', summary: '测试贴底滚动', detail: '测试贴底滚动', status: 'done' },
            { id: 2, seq: 2, at: '2026-12-12T08:00:05.000Z', kind: 'say', summary: '最新一条工作台回复', detail: '最新一条工作台回复', status: 'done' },
          ],
          last: 2,
        })
      }
      if (url.startsWith('api/tickets/tk_term_seg/terminal')) {
        termUrls.push(url)
        if (url.includes('before=4096')) {
          return jsonRes({
            ticketId: 'tk_term_seg',
            text: '[older-chunk] 更早的终端日志行 001\n',
            startOffset: 0,
            endOffset: 4096,
            totalBytes: 8192,
            hasMore: false,
            updatedAt: '2026-12-12T08:05:00.000Z',
          })
        }
        return jsonRes({
          ticketId: 'tk_term_seg',
          text: '[tail-chunk] 最新的终端日志行 999\n',
          startOffset: 4096,
          endOffset: 8192,
          totalBytes: 8192,
          hasMore: true,
          updatedAt: '2026-12-12T08:05:00.000Z',
        })
      }
      if (url.startsWith('api/tickets/tk_term_seg')) {
        return jsonRes({
          id: 'tk_term_seg',
          title: '终端分段与贴底测试工单',
          status: 'ended',
          runnerId: 'claude-code',
          deliverables: [],
          previews: [],
        })
      }
      return await baseFetch(input, init)
    }) as typeof fetch

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(WorkbenchPage, { ticketId: 'tk_term_seg' }),
      ),
    )

    // 1. 验证对话流渲染后，未打开终端检查器时不会预先拉取终端日志
    expect(await screen.findByText('最新一条工作台回复')).toBeTruthy()
    expect(termUrls).toHaveLength(0)

    // 模拟可滚动高度并验证默认贴底逻辑将 scrollTop 置为 scrollHeight
    const feedEl = document.querySelector('.wb-feed') as HTMLDivElement
    expect(feedEl).not.toBeNull()
    Object.defineProperty(feedEl, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(feedEl, 'clientHeight', { configurable: true, value: 400 })
    fireEvent.scroll(feedEl, { target: { scrollTop: 0 } })
    const jumpBtn = await screen.findByRole('button', { name: /回到底部/ })
    fireEvent.click(jumpBtn)
    expect(feedEl.scrollTop).toBe(1200)

    // 2. 打开检查器终端 Tab -> 按 tailBytes=32768 拉取最新一段并显示「加载更早日志」
    fireEvent.click(screen.getByRole('button', { name: '检查器' }))
    expect(await screen.findByText(/\[tail-chunk\] 最新的终端日志行 999/)).toBeTruthy()
    expect(termUrls.some(u => u.includes('tailBytes=32768'))).toBe(true)

    const olderBtn = await screen.findByRole('button', { name: /加载更早日志/ })
    fireEvent.click(olderBtn)
    expect(await screen.findByText(/\[older-chunk\] 更早的终端日志行 001/)).toBeTruthy()
    expect(termUrls.some(u => u.includes('before=4096'))).toBe(true)
    // 加载完开头后按钮自动消失
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /加载更早日志/ })).toBeNull()
    })
  })
})
