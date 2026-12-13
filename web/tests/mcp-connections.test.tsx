// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HubPage } from '../src/hub'
import { DialogHost } from '../src/ui'
import { Settings } from '../src/settings'

const base = { id: 'docs', name: '个人文档', transport: 'http', revision: 'a'.repeat(32), exposeToDirector: true }
const last = { source: 'discovery', checkedAt: '2026-12-13T16:30:00Z', latencyMs: 15, toolCount: 3 }
const requests: string[] = []
const posted: unknown[] = []
function setup(servers: any[], response = 200) {
  window.location.hash = '#/hub?tab=mcp'
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'https://fixture.invalid/').pathname
    requests.push(path)
    if (init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)))
      if (response !== 200) return Response.json({ message: 'NO_ECHO' }, { status: response })
      servers[0] = { ...servers[0], last: { ...last, source: 'manual', toolCount: 2 } }
      return Response.json(servers[0])
    }
    if (path === '/api/settings/mcp/status') return Response.json({ enabled: true, servers })
    return Response.json({ items: [] })
  })
  render(<><HubPage /><DialogHost /></>)
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
  requests.length = posted.length = 0
})

describe('能力中心 → MCP 能力', () => {
  it('页面只读元数据，不读取配置或发起检查；重新检查只提交已选的编号和版本', async () => {
    setup([{ ...base, url: 'NO_ECHO', args: ['NO_ECHO'], last }])
    const card = within(await screen.findByRole('article', { name: '个人文档' }))
    expect(card.getByText(/发现 3 个工具/)).toBeTruthy()
    expect(card.getByText(/工具发现/)).toBeTruthy()
    expect(requests).not.toContain('/api/settings/mcp')
    expect(posted).toEqual([])
    fireEvent.click(card.getByRole('button', { name: '重新检查' }))
    await screen.findByText(/发现 2 个工具/)
    expect(posted).toEqual([{ serverId: 'docs', revision: base.revision }])
    expect(document.body.textContent).not.toContain('NO_ECHO')
  })

  it('本地 stdio 明确告知会启动进程，取消不执行，确认才提交', async () => {
    setup([{ ...base, transport: 'stdio' }])
    const button = await screen.findByRole('button', { name: '启动并检查' })
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(posted).toHaveLength(0)
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: '确认启动' }))
    await waitFor(() => expect(posted).toEqual([{ serverId: 'docs', revision: base.revision, confirmLocal: true }]))
  })

  it('设置页本机探测也有启动提示，继续使用原有的已保存编号接口', async () => {
    window.location.hash = '#/settings/mcp'
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push({ path: new URL(String(input), 'https://fixture.invalid/').pathname, body: JSON.parse(String(init.body)) })
        return Response.json({ ok: true, message: '探测完成', tools: [] })
      }
      return Response.json({ enabled: true, servers: [{ ...base, transport: 'stdio', enabled: true }] })
    })
    render(<><Settings /><DialogHost /></>)
    fireEvent.click(await screen.findByText('个人文档（stdio）'))
    const button = await screen.findByRole('button', { name: '启动本机服务并列出工具' })
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(posted).toEqual([])
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: '确认启动' }))
    await waitFor(() => expect(posted).toEqual([{ path: '/api/settings/mcp/test', body: { serverId: 'docs' } }]))
  })

  it('配置不足与已停用不提供探测，授权错误有恢复路径，过期按钮不自动重试', async () => {
    setup([{ ...base, last: { ...last, issue: 'auth' } }, { ...base, id: 'off', name: '服务二', blocked: 'disabled' },
      { ...base, id: 'empty', name: '服务三', blocked: 'incomplete' }], 409)
    await screen.findByText(/凭证需要检查/)
    for (const name of ['服务二', '服务三']) {
      expect(within(screen.getByRole('article', { name })).queryByRole('button')).toBeNull()
    }
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }))
    expect((await screen.findByRole('alert')).textContent).toContain('请核对')
    expect(document.body.textContent).not.toContain('NO_ECHO')
    expect(posted).toHaveLength(1)
  })
})
