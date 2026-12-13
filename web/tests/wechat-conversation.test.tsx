// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WechatConversation } from '../src/components/WechatConversation'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const current = { id: 's1', userId: 'bound-user', channel: 'wechat', title: '微信已有对话', messageCount: 4 }
const stale = { ...current, id: 's0', userId: 'previous', title: '此前的用户' }
function setup({ bound = true, existing = true, allowed = ['bound-user'], direct = false } = {}) {
  const status = { mode: 'ilink', state: 'connected', ilink: { bound, userId: 'bound-user', accountId: 'not-a-recipient' } }
  const cfg = { mode: 'ilink', enabled: true, routingMode: direct ? 'direct' : 'director', allowedUsers: allowed }
  const writes: unknown[] = []
  const onOpen = vi.fn()
  const refresh = vi.fn(async () => {})
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') writes.push([url, init.method, JSON.parse(String(init.body))])
    if (url === 'api/settings/wechat/status') return Response.json(status)
    if (url === 'api/settings/wechat') return Response.json(cfg)
    if (url === 'api/director/sessions') return Response.json({ ok: true, session: current }, { status: 201 })
    throw new Error('unexpected request')
  }))
  render(<WechatConversation sessions={existing ? [stale, current] : [stale]} directorEnabled onOpen={onOpen} onClose={vi.fn()} refresh={refresh} />)
  return { writes, onOpen, refresh, cfg, status }
}

describe('新建智能体 · 微信对话', () => {
  it('只打开当前绑定的微信会话，不重置、不改默认、不外发', async () => {
    const { writes, onOpen } = setup()
    fireEvent.click(await screen.findByRole('button', { name: '打开微信对话' }))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('s1'))
    expect(writes).toEqual([])
    expect(screen.queryByText('此前的用户')).toBeNull()
  })

  it.each([{ bound: false }, { allowed: ['previous'] }, { direct: true }, { existing: false, allowed: [] }])('无法确认身份或路由时只引导查看设置 %o', async args => {
    const { writes, onOpen } = setup(args)
    const link = await screen.findByRole('link', { name: '前往微信设置' })
    expect(link.getAttribute('href')).toBe('#/settings/wechat')
    expect(screen.queryByRole('button', { name: '打开微信对话' })).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('只为已授权的当前 iLink 用户初始化本地对话，不用机器人 ID', async () => {
    const { writes, onOpen, refresh } = setup({ existing: false })
    fireEvent.click(await screen.findByRole('button', { name: '打开微信对话' }))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('s1'))
    expect(refresh).toHaveBeenCalledOnce()
    expect(writes).toEqual([['api/director/sessions', 'POST', {
      channel: 'wechat', userId: 'bound-user', title: '微信对话', resetIfExists: false,
    }]])
  })

  it('点击前切换微信绑定则拒绝沿用旧身份', async () => {
    const { writes, onOpen, status } = setup({ existing: false })
    const button = await screen.findByRole('button', { name: '打开微信对话' })
    status.ilink.userId = 'previous'
    fireEvent.click(button)
    await screen.findByRole('alert')
    expect(onOpen).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })
})
