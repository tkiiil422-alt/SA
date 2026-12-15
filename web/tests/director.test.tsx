// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Director } from '../src/director'
import { LiveContext } from '../src/useLive'
import { DialogHost, ToastHost } from '../src/ui'

function sseResponse(events: string[]): Response {
  const enc = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of events) controller.enqueue(enc.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('Director (SA助手 Grok Bot 级交互体验)', () => {
  const origFetch = globalThis.fetch
  let calls: Array<{ url: string; method: string; body?: any }> = []
  let detailBusy = false
  let reconnectHoldResolve: (() => void) | null = null
  let extraSessions: Array<typeof baseSession> = []
  let extraAssistantChoiceMsg = false

  const baseSession: {
    id: string
    channel: 'web'
    userId: string
    title: string
    summary: string
    preferences: Record<string, unknown>
    messageCount: number
    pendingActions: number
    updatedAt: string
  } = {
    id: 'sess_web_1',
    channel: 'web',
    userId: 'console',
    title: '网页 SA助手 (console)',
    summary: '',
    preferences: { thinkingLevel: 'medium' },
    messageCount: 4,
    pendingActions: 0,
    updatedAt: '2026-12-08T12:00:00.000Z',
  }

  beforeEach(() => {
    localStorage.clear()
    calls = []
    detailBusy = false
    reconnectHoldResolve = null
    extraSessions = []
    extraAssistantChoiceMsg = false
    baseSession.title = '网页 SA助手 (console)'
    baseSession.preferences = { thinkingLevel: 'medium' }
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
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })

      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/browser/session?')) return Response.json({ state: 'disabled' })
      if (url === 'api/director/sessions') {
        return jsonRes({
          status: {
            enabled: true,
            model: 'p1/claude-sonnet',
            modelContextWindow: 128000,
            contextWindowPercent: 80,
            effectiveContextTokens: 102400,
            effectiveOutputTokens: 8192,
            notifyScope: 'all',
            confirmHighRisk: true,
            sessions: 1,
            pendingActions: 0,
            pendingFollowups: 0,
            todayUsd: 0.05,
            dailyUsd: 5,
          },
          items: [baseSession, ...extraSessions],
          pendingActions: [],
        })
      }
      if (url === 'api/projects') {
        return jsonRes({ items: [{ id: 'p_1', name: '商城前端', status: 'ready' }] })
      }
      if (url === 'api/models') {
        return jsonRes({
          default: 'p1/claude-sonnet',
          items: [{ ref: 'p1/claude-sonnet', provider: 'p1', providerName: 'P1', model: 'claude-sonnet', label: 'Sonnet', enabled: true, supportsThinking: true }],
        })
      }
      if (url === 'api/runners') {
        return jsonRes({
          items: [
            {
              id: 'claude-code',
              name: 'Claude Code CLI',
              kind: 'agent',
              available: true,
              supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'],
            },
            {
              id: 'agy',
              name: 'Antigravity (AGY) CLI',
              kind: 'agent',
              available: true,
              supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
            },
            {
              id: 'script',
              name: '内置脚本执行器',
              kind: 'script',
              available: true,
              supportedPermissionModes: [],
            },
          ],
        })
      }
      if (url.startsWith('api/director/sessions/sess_web_1/stream')) {
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'start', sessionId: 'sess_web_1', model: 'p1/claude-sonnet' })}\n\n`))
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'thought_delta', step: 1, delta: '刷新重连后的实时思考片段' })}\n\n`))
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'text_delta', step: 1, delta: '刷新重连后的实时回复正文' })}\n\n`))
            await new Promise<void>(resolve => { reconnectHoldResolve = resolve })
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'done', result: { ok: true, reply: '刷新重连后的实时回复正文' } })}\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const sessionPatchMatch = /^api\/director\/sessions\/([^/?]+)$/.exec(url)
      if (sessionPatchMatch && method === 'PATCH') {
        const sid = decodeURIComponent(sessionPatchMatch[1]!)
        const target = [baseSession, ...extraSessions].find(s => s.id === sid)
        if (target) {
          if (body?.title) target.title = body.title
          if (body?.thinkingLevel !== undefined) {
            const nextPrefs = { ...target.preferences }
            if (body.thinkingLevel) nextPrefs.thinkingLevel = body.thinkingLevel
            else delete nextPrefs.thinkingLevel
            target.preferences = nextPrefs
          }
          if (body && 'permissionMode' in body) {
            const nextPrefs = { ...target.preferences }
            if (body.permissionMode) nextPrefs.permissionMode = body.permissionMode
            else delete nextPrefs.permissionMode
            target.preferences = nextPrefs
          }
          return jsonRes({ ok: true, session: target })
        }
        return jsonRes({ ok: false }, 404)
      }
      const compactMatch = /^api\/director\/sessions\/([^/?]+)\/compact$/.exec(url)
      if (compactMatch && method === 'POST') {
        return jsonRes({ ok: true, compacted: true, archivedCount: 4, message: '已整理并压缩 4 条历史消息。' })
      }
      const sessionDetailMatch = /^api\/director\/sessions\/([^/?]+)(?:\?.*)?$/.exec(url)
      if (sessionDetailMatch && !url.includes('/stream')) {
        const sid = decodeURIComponent(sessionDetailMatch[1]!)
        const target = [baseSession, ...extraSessions].find(s => s.id === sid) ?? baseSession
        const baseMessages = target.id === baseSession.id
          ? [
              {
                id: 1,
                sessionId: 'sess_web_1',
                role: 'user',
                content: '帮我检查支付接口',
                meta: { context: { projectId: 'p_1', projectName: '商城前端', projectMode: 'worktree', thinkingLevel: 'high' } },
                archived: false,
                createdAt: '2026-12-08T11:50:00.000Z',
              },
              {
                id: 2,
                sessionId: 'sess_web_1',
                role: 'assistant',
                content: '已完成支付接口安全审查。',
                toolCalls: [{ id: 'tc_h1', name: 'platform_query', arguments: { action: 'overview' } }],
                meta: { thought: '先看概览再查工单日志', model: 'p1/claude-sonnet', thinkingLevel: 'high', durationMs: 320, toolsCount: 1 },
                archived: false,
                createdAt: '2026-12-08T11:50:05.000Z',
              },
              {
                id: 3,
                sessionId: 'sess_web_1',
                role: 'tool',
                content: '{"ok":true,"slots":{"used":1,"max":4}}',
                toolCallId: 'tc_h1',
                toolName: 'platform_query',
                meta: { ok: true, ms: 45 },
                archived: false,
                createdAt: '2026-12-08T11:50:02.000Z',
              },
              {
                id: 4,
                sessionId: 'sess_web_1',
                role: 'user',
                content: '[需求上下文约束]\n- 目标项目：legacy-proj\n- 执行策略：先出方案\n\n继续核查历史问题',
                archived: false,
                createdAt: '2026-12-08T11:55:00.000Z',
              },
              ...(extraAssistantChoiceMsg ? [{
                id: 5,
                sessionId: 'sess_web_1',
                role: 'assistant',
                content: '请选择下一步执行方式：\n「立即派单」「先出方案」',
                archived: false,
                createdAt: '2026-12-08T11:56:00.000Z',
              }] : []),
            ]
          : [
              {
                id: 101,
                sessionId: target.id,
                role: 'user',
                content: '只读会话规划需求',
                archived: false,
                createdAt: '2026-12-08T12:10:00.000Z',
              },
            ]
        return jsonRes({
          session: target,
          busy: detailBusy,
          busySince: detailBusy ? '2026-12-08T12:00:05.000Z' : undefined,
          messages: baseMessages,
          pendingActions: [],
          followups: [],
          hasMore: false,
        })
      }
      if (url === 'api/director/chat/stream' && method === 'POST') {
        const target = [baseSession, ...extraSessions].find(s => s.id === body?.sessionId) ?? baseSession
        if (body?.context && 'permissionMode' in body.context) {
          if (body.context.permissionMode === null) {
            const next = { ...target.preferences }
            delete next.permissionMode
            target.preferences = next
          } else if (typeof body.context.permissionMode === 'string') {
            target.preferences = { ...target.preferences, permissionMode: body.context.permissionMode }
          }
        }
        return sseResponse([
          `event: progress\ndata: ${JSON.stringify({ type: 'start', sessionId: target.id, model: 'p1/claude-sonnet' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'thinking', step: 1, message: '正在分析请求' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'thought_delta', step: 1, delta: '流式深度推理：检查当前服务负载。' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'tool_start', step: 1, name: 'host_ops', action: 'host_inspect', summary: '查询宿主机状态' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'tool_done', step: 1, name: 'host_ops', action: 'host_inspect', ok: true, ms: 25, summary: '内存 45%' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'text_delta', step: 1, delta: 'SA助手已完成核查，宿主机一切正常。' })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: 'done', result: { sessionId: target.id, reply: 'SA助手已完成核查，宿主机一切正常。', model: 'p1/claude-sonnet' }, durationMs: 120, toolCallsCount: 1 })}\n\n`,
        ])
      }
      return jsonRes({})
    }) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('在当前网页会话中接管验证、交还，且不自动发送下一条消息', async () => {
    const fallback = globalThis.fetch
    const controls: any[] = []
    const active = { state: 'active', origin: 'https://portal.example/secret?otp=never-show', runId: 'browser-A' }
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'api/browser/session?sessionId=sess_web_1') return Response.json(active)
      if (String(input) === 'api/browser/control') {
        const body = JSON.parse(String(init?.body))
        controls.push(body)
        return Response.json(body.action === 'takeover' ? { ...active, state: 'human', reason: 'verification' }
          : body.action === 'stop' ? { state: 'closed' } : active)
      }
      return fallback(input, init)
    }) as typeof fetch
    render(<LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
      <Director /><ToastHost /><DialogHost />
    </LiveContext.Provider>)
    const toolbar = within(await screen.findByRole('region', { name: '浏览器控制' }))
    expect(toolbar.getByText('portal.example')).toBeTruthy()
    expect(screen.queryByText(/never-show/)).toBeNull()
    fireEvent.click(toolbar.getByRole('button', { name: '我来接管' }))
    expect(await toolbar.findByText(/在专用窗口完成验证/)).toBeTruthy()
    fireEvent.click(toolbar.getByRole('button', { name: '交还助手' }))
    await toolbar.findByText('助手可操作')
    fireEvent.click(toolbar.getByRole('button', { name: '停止浏览器' }))
    await toolbar.findByText('浏览器已关闭')
    expect(controls).toEqual([
      { action: 'takeover', force: true, sessionId: 'sess_web_1', runId: 'browser-A' },
      { action: 'resume', sessionId: 'sess_web_1', runId: 'browser-A' },
      { action: 'stop', sessionId: 'sess_web_1', runId: 'browser-A' },
    ])
    expect(calls.some(c => c.url === 'api/director/chat/stream')).toBe(false)
  })

  it('渲染 SA助手 思考折叠卡、结构化上下文胶囊、剥离历史 [需求上下文约束]、斜杠命令与 PATCH 重命名/思考等级', async () => {
    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    // 1. 验证历史结构化上下文胶囊与历史 [需求上下文约束] 自动剥离折叠
    await screen.findByText('帮我检查支付接口')
    expect(screen.getByText(/项目：商城前端/)).toBeTruthy()
    expect(screen.getByText('继续核查历史问题')).toBeTruthy()
    expect(screen.getByText('上下文约束（2 项）')).toBeTruthy()

    // 2. 验证历史思考与行动轨可折叠展开
    const trackBtn = screen.getByRole('button', { name: /已深度思考.*1 项工具调用/ })
    fireEvent.click(trackBtn)
    expect(await screen.findByText('先看概览再查工单日志')).toBeTruthy()

    // 3. 验证斜杠命令菜单
    const input = screen.getByPlaceholderText(/向 GY 智能体 下达目标/)
    fireEvent.change(input, { target: { value: '/' } })
    const slashList = await screen.findByRole('listbox', { name: '斜杠命令补全' })
    expect(within(slashList).getByText('/状态')).toBeTruthy()
    expect(within(slashList).getByText('/计划')).toBeTruthy()
    expect(within(slashList).getByText('/SA')).toBeTruthy()
    fireEvent.change(input, { target: { value: '' } })

    // 4. 验证顶栏重命名会话（PATCH /api/director/sessions/:id）
    fireEvent.click(screen.getByRole('button', { name: '重命名当前会话' }))
    const renameInput = screen.getByPlaceholderText('输入新的对话标题…')
    fireEvent.change(renameInput, { target: { value: 'SA助手支付专项' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const patchTitle = calls.find(c => c.method === 'PATCH' && c.body?.title === 'SA助手支付专项')
      expect(patchTitle).toBeDefined()
    })

    // 5. 验证切换思考等级（PATCH /api/director/sessions/:id）
    const thinkSel = screen.getByLabelText('思考深度等级')
    fireEvent.change(thinkSel, { target: { value: 'high' } })
    await waitFor(() => {
      const patchThink = calls.find(c => c.method === 'PATCH' && c.body?.thinkingLevel === 'high')
      expect(patchThink).toBeDefined()
    })

    // 6. 验证发送消息消费 thought_delta + 结构化 context 且不拼接 [需求上下文约束]
    fireEvent.change(input, { target: { value: '帮我巡检主机负载' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => {
      const streamCall = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST')
      expect(streamCall).toBeDefined()
      expect(streamCall!.body.text).toBe('帮我巡检主机负载')
      expect(streamCall!.body.text).not.toContain('[需求上下文约束]')
      expect(streamCall!.body.thinkingLevel).toBe('high')
    })
  })

  it('检测到 detail.busy=true 时自动挂载 GET /api/director/sessions/:id/stream 刷新重连', async () => {
    detailBusy = true
    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
      </LiveContext.Provider>,
    )

    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/director/sessions/sess_web_1/stream')).toBe(true)
    })
    expect(await screen.findByText(/刷新重连后的实时思考片段/)).toBeTruthy()
    expect(await screen.findByText(/刷新重连后的实时回复正文/)).toBeTruthy()
    reconnectHoldResolve?.()
  })

  it('上下文面板支持选择偏好执行权限（最高完全权限）、渲染胶囊与透传/清除 context.permissionMode 及引擎兼容校验', async () => {
    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    await screen.findByText('帮我检查支付接口')

    // 1. 打开上下文面板，选择 AGY 引擎与「⚡ 完全权限」
    fireEvent.click(screen.getByRole('button', { name: /上下文/ }))
    const runnerSel = screen.getByLabelText('偏好执行引擎') as HTMLSelectElement
    fireEvent.change(runnerSel, { target: { value: 'agy' } })

    const permSel = screen.getByLabelText('偏好执行权限') as HTMLSelectElement
    // AGY 不支持 dontAsk，选项应按 supportedPermissionModes 过滤
    expect([...permSel.options].some(o => o.value === 'dontAsk')).toBe(false)
    expect([...permSel.options].some(o => o.value === 'bypassPermissions')).toBe(true)

    fireEvent.change(permSel, { target: { value: 'bypassPermissions' } })
    expect(permSel.className).toContain('is-bypass')

    // 校验胶囊高亮与 localStorage 持久化
    const ctxBar = screen.getByLabelText('已激活上下文胶囊')
    const permChip = within(ctxBar).getByText('权限：⚡ 完全权限')
    expect(permChip.closest('.dir-ctxchip')?.className).toContain('is-bypass')
    const saved = JSON.parse(localStorage.getItem('sa-director-ctx-v1') || '{}')
    expect(saved.runnerId).toBe('agy')
    expect(saved.permissionMode).toBe('bypassPermissions')

    // 2. 发送消息时自动携带 context.permissionMode = 'bypassPermissions'
    const input = screen.getByPlaceholderText(/向 GY 智能体 下达目标/)
    fireEvent.change(input, { target: { value: '用 AGY 完全权限修复问题' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await waitFor(() => {
      const streamCall = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST' && c.body?.text === '用 AGY 完全权限修复问题')
      expect(streamCall).toBeDefined()
      expect(streamCall!.body.context).toMatchObject({
        runnerId: 'agy',
        permissionMode: 'bypassPermissions',
      })
      // 等待流完成后会话详情重新拉取并同步 session.preferences.permissionMode
      const detailCallsAfterSend = calls.filter(c => c.url.startsWith('api/director/sessions/sess_web_1') && c.method === 'GET')
      expect(detailCallsAfterSend.length).toBeGreaterThanOrEqual(2)
    })

    // 3. 移除胶囊后下一次发送应显式传 permissionMode: null 以清除会话偏好
    fireEvent.click(screen.getByRole('button', { name: '移除 权限：⚡ 完全权限' }))
    expect(within(screen.getByLabelText('已激活上下文胶囊')).queryByText('权限：⚡ 完全权限')).toBeNull()

    fireEvent.change(input, { target: { value: '改回默认权限继续' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await waitFor(() => {
      const clearCall = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST' && c.body?.text === '改回默认权限继续')
      expect(clearCall).toBeDefined()
      expect(clearCall!.body.context.permissionMode).toBeNull()
      expect(baseSession.preferences.permissionMode).toBeUndefined()
    })

    // 4. 切换至 claude-code 选 dontAsk，再切至 agy 时自动清除不兼容权限；切至 script 时禁用权限选择器
    fireEvent.change(runnerSel, { target: { value: 'claude-code' } })
    expect([...permSel.options].some(o => o.value === 'dontAsk')).toBe(true)
    fireEvent.change(permSel, { target: { value: 'dontAsk' } })
    expect(permSel.value).toBe('dontAsk')

    fireEvent.change(runnerSel, { target: { value: 'agy' } })
    expect(permSel.value).toBe('')

    fireEvent.change(runnerSel, { target: { value: 'script' } })
    expect(permSel.disabled).toBe(true)
  })

  it('权限边界回归：立即 PATCH 同步防止清除复活、快捷按钮透传上下文、多会话隔离与 script 中转切至不兼容引擎清除', async () => {
    extraAssistantChoiceMsg = true
    baseSession.preferences = { thinkingLevel: 'medium', permissionMode: 'dontAsk' }
    extraSessions = [
      {
        id: 'sess_plan_2',
        channel: 'web',
        userId: 'plan_user',
        title: '只读架构规划会话',
        summary: '',
        preferences: { thinkingLevel: 'medium', permissionMode: 'plan' },
        messageCount: 1,
        pendingActions: 0,
        updatedAt: '2026-12-08T12:05:00.000Z',
      },
    ]

    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    await screen.findByText('帮我检查支付接口')
    // 1. 服务端有 dontAsk 时先切 script 再切不支持 dontAsk 的 agy：必须自动清空并立即 PATCH { permissionMode: null }，下轮发送亦显式传 null
    fireEvent.click(screen.getByRole('button', { name: /上下文/ }))
    const runnerSel = screen.getByLabelText('偏好执行引擎') as HTMLSelectElement
    const permSel = screen.getByLabelText('偏好执行权限') as HTMLSelectElement
    expect(permSel.value).toBe('dontAsk')

    fireEvent.change(runnerSel, { target: { value: 'script' } })
    expect(permSel.disabled).toBe(true)

    fireEvent.change(runnerSel, { target: { value: 'agy' } })
    expect(permSel.disabled).toBe(false)
    expect(permSel.value).toBe('')
    await waitFor(() => {
      const clearPatch = calls.find(c => c.url === 'api/director/sessions/sess_web_1' && c.method === 'PATCH' && c.body?.permissionMode === null)
      expect(clearPatch).toBeDefined()
      expect(baseSession.preferences.permissionMode).toBeUndefined()
    })

    // 2. 选择「⚡ 完全权限」后立刻触发 PATCH 同步，且点击 SA助手 快捷选项按钮「立即派单」自动透传 permissionMode 与 runnerId
    fireEvent.change(permSel, { target: { value: 'bypassPermissions' } })
    await waitFor(() => {
      const setPatch = calls.find(c => c.url === 'api/director/sessions/sess_web_1' && c.method === 'PATCH' && c.body?.permissionMode === 'bypassPermissions')
      expect(setPatch).toBeDefined()
      expect(baseSession.preferences.permissionMode).toBe('bypassPermissions')
    })

    fireEvent.click(screen.getByRole('button', { name: '立即派单' }))
    await waitFor(() => {
      const quickCall = calls.find(c => c.url === 'api/director/chat/stream' && c.method === 'POST' && c.body?.text === '立即派单')
      expect(quickCall).toBeDefined()
      expect(quickCall!.body.context).toMatchObject({
        runnerId: 'agy',
        permissionMode: 'bypassPermissions',
      })
    })

    // 3. 此时 localStorage 残留 bypassPermissions，切换到服务端已有 plan 权限的会话 B，不得越权覆盖为 bypassPermissions
    fireEvent.click(screen.getByTitle('切换或管理历史对话'))
    fireEvent.click(await screen.findByText('只读架构规划会话'))
    await screen.findByText('只读会话规划需求')

    await waitFor(() => {
      expect((screen.getByLabelText('偏好执行权限') as HTMLSelectElement).value).toBe('plan')
      expect(within(screen.getByLabelText('已激活上下文胶囊')).getByText('权限：仅规划只读')).toBeTruthy()
    })

    // 4. 在会话 B 中移除权限胶囊后，立刻 PATCH 清除服务端，再次切回会话 A 再切回会话 B 不会幽灵复活
    fireEvent.click(screen.getByRole('button', { name: '移除 权限：仅规划只读' }))
    await waitFor(() => {
      const clearPlanPatch = calls.find(c => c.url === 'api/director/sessions/sess_plan_2' && c.method === 'PATCH' && c.body?.permissionMode === null)
      expect(clearPlanPatch).toBeDefined()
      expect(extraSessions[0]!.preferences.permissionMode).toBeUndefined()
    })
  })

  it('切换会话隔离防串台（不残留旧会话消息与活跃流）且支持手动「压缩上下文」与 /压缩 指令', async () => {
    detailBusy = true
    extraSessions = [
      {
        id: 'sess_clean_2',
        channel: 'web',
        userId: 'user_2',
        title: '第二个干净会话',
        summary: '',
        preferences: { thinkingLevel: 'medium' },
        messageCount: 1,
        pendingActions: 0,
        updatedAt: '2026-12-08T12:15:00.000Z',
      },
    ]

    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    // 1. 会话 A 处于 busy 重连状态，展示其历史消息与实时重连输出
    await screen.findByText('帮我检查支付接口')
    expect(await screen.findByText(/刷新重连后的实时回复正文/)).toBeTruthy()

    // 2. 切到会话 B 后，立即清除会话 A 的历史消息与重连流，避免串台
    detailBusy = false
    fireEvent.click(screen.getByTitle('切换或管理历史对话'))
    fireEvent.click(await screen.findByText('第二个干净会话'))
    await screen.findByText('只读会话规划需求')
    expect(screen.queryByText('帮我检查支付接口')).toBeNull()
    expect(screen.queryByText(/刷新重连后的实时回复正文/)).toBeNull()

    // 3. 验证「更多会话操作」中的「压缩上下文」按钮触发 POST /compact
    fireEvent.click(screen.getByRole('button', { name: '更多会话操作' }))
    const compactBtn = await screen.findByRole('button', { name: '压缩上下文' })
    fireEvent.click(compactBtn)
    await waitFor(() => {
      expect(calls.some(c => c.url === 'api/director/sessions/sess_clean_2/compact' && c.method === 'POST')).toBe(true)
    })

    // 4. 验证斜杠命令菜单包含 /压缩
    const input = screen.getByPlaceholderText(/向 GY 智能体 下达目标/)
    fireEvent.change(input, { target: { value: '/压缩' } })
    const slashList = await screen.findByRole('listbox', { name: '斜杠命令补全' })
    expect(within(slashList).getByText('/压缩')).toBeTruthy()
    reconnectHoldResolve?.()
  })

  it('发送指令进行中不会提前重复拉取详情，且不出现两条重复用户指令气泡', async () => {
    let releaseSendStream: (() => void) | null = null
    const baseFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === 'api/director/chat/stream' && init?.method === 'POST') {
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'start', sessionId: 'sess_web_1', model: 'p1/claude-sonnet' })}\n\n`))
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'thinking', step: 1, message: '正在执行测试任务' })}\n\n`))
            await new Promise<void>(resolve => { releaseSendStream = resolve })
            controller.enqueue(enc.encode(`event: progress\ndata: ${JSON.stringify({ type: 'done', result: { sessionId: 'sess_web_1', reply: '测试已完成', model: 'p1/claude-sonnet' }, durationMs: 80 })}\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    await screen.findByText('帮我检查支付接口')
    const detailCallsBefore = calls.filter(c => c.url.startsWith('api/director/sessions/sess_web_1') && c.method === 'GET').length

    const input = screen.getByPlaceholderText(/向 GY 智能体 下达目标/)
    fireEvent.change(input, { target: { value: '测试Claude多智能体模式是否正常' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await screen.findAllByText('正在执行测试任务')
    // 发送进行中不得因为 sending 状态切换而额外触发 GET /sessions/:id
    const detailCallsDuring = calls.filter(c => c.url.startsWith('api/director/sessions/sess_web_1') && c.method === 'GET').length
    expect(detailCallsDuring).toBe(detailCallsBefore)
    // 页面中同一条用户指令只能渲染 1 次
    expect(screen.getAllByText('测试Claude多智能体模式是否正常')).toHaveLength(1)

    releaseSendStream?.()
    await waitFor(() => {
      const detailCallsAfter = calls.filter(c => c.url.startsWith('api/director/sessions/sess_web_1') && c.method === 'GET').length
      expect(detailCallsAfter).toBeGreaterThan(detailCallsDuring)
    })
  })

  it('支持默认优先打开对话设置：首次挂载优先打开 defaultSessionId，并在对话列表与顶栏一键设为默认 / 取消默认', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = []
    let defaultSid: string | null = 'sess_feishu_9'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })

      if (url === 'api/director/default-session' && method === 'PUT') {
        defaultSid = body?.sessionId ?? null
        return new Response(JSON.stringify({ ok: true, defaultSessionId: defaultSid }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('api/browser/session?')) return Response.json({ state: 'disabled' })
      if (url === 'api/director/sessions') {
        return new Response(JSON.stringify({
          status: { enabled: true, model: 'p1/claude-sonnet' },
          defaultSessionId: defaultSid,
          items: [
            {
              id: 'sess_web_1',
              channel: 'web',
              userId: 'console',
              title: '日常研发对话',
              messageCount: 3,
              pendingActions: 0,
              createdAt: '2026-12-11T07:00:00Z',
              updatedAt: '2026-12-11T07:30:00Z',
              lastMessage: '网页对话最新内容',
            },
            {
              id: 'sess_feishu_9',
              channel: 'feishu',
              userId: 'ou_boss',
              title: '飞书核心值守群',
              messageCount: 12,
              pendingActions: 0,
              createdAt: '2026-12-11T06:00:00Z',
              updatedAt: '2026-12-11T07:20:00Z',
              lastMessage: '飞书核心对话内容',
            },
          ],
          pendingActions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.startsWith('api/director/sessions/sess_feishu_9')) {
        return new Response(JSON.stringify({
          session: {
            id: 'sess_feishu_9',
            channel: 'feishu',
            userId: 'ou_boss',
            title: '飞书核心值守群',
            messageCount: 1,
            createdAt: '2026-12-11T06:00:00Z',
            updatedAt: '2026-12-11T07:20:00Z',
          },
          busy: false,
          messages: [{ id: 101, sessionId: 'sess_feishu_9', role: 'assistant', content: '欢迎回到默认飞书值守对话', archived: false, createdAt: '2026-12-11T07:20:00Z' }],
          pendingActions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.startsWith('api/director/sessions/sess_web_1')) {
        return new Response(JSON.stringify({
          session: {
            id: 'sess_web_1',
            channel: 'web',
            userId: 'console',
            title: '日常研发对话',
            messageCount: 1,
            createdAt: '2026-12-11T07:00:00Z',
            updatedAt: '2026-12-11T07:30:00Z',
          },
          busy: false,
          messages: [{ id: 102, sessionId: 'sess_web_1', role: 'assistant', content: '日常网页研发对话消息', archived: false, createdAt: '2026-12-11T07:30:00Z' }],
          pendingActions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const { container } = render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <Director />
        <ToastHost />
        <DialogHost />
      </LiveContext.Provider>,
    )

    // 即使 web 会话在列表首位，也必须优先自动打开 defaultSessionId 指定的飞书会话
    await screen.findByText('欢迎回到默认飞书值守对话')
    expect(container.querySelector('.dir-sessbtn')?.textContent).toContain('飞书核心值守群')
    expect(container.querySelector('.dir-sessbtn')?.textContent).toContain('默认')

    // 打开对话列表抽屉，默认会话自动排第一，点另一会话的「设为默认」
    fireEvent.click(container.querySelector('.dir-sessbtn') as HTMLButtonElement)
    const rows = document.querySelectorAll('.dir-sessrow')
    expect(rows[0]?.textContent).toContain('飞书核心值守群')
    expect(rows[0]?.textContent).toContain('默认打开')

    fireEvent.click(screen.getByRole('button', { name: '设为默认 日常研发对话' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/director/default-session' && c.body?.sessionId === 'sess_web_1')).toBe(true))

    // 点击「恢复自动」取消默认设置
    fireEvent.click(screen.getByRole('button', { name: '恢复自动' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/director/default-session' && c.body?.sessionId === null)).toBe(true))
  })
})
